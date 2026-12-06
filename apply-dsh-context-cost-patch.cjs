#!/usr/bin/env node
/**
 * apply-dsh-context-cost-patch.cjs  (v2)
 *
 * Adds a gateway price source to dsh-context and patches its host bundle so the
 * plugin's price book merges those prices. Works for any self-hosted gateway
 * whose prices can be obtained; the "source" selects how.
 *
 * Sources:
 *   litellm     GET {gateway}/v1/model/info  (falls back to /model/info,
 *               /v2/model/info, /model_group/info). Reads input_cost_per_token,
 *               output_cost_per_token, cache_read_input_token_cost,
 *               cache_creation_input_token_cost.
 *   openrouter  GET {gateway}/api/v1/models. Reads pricing.prompt,
 *               pricing.completion, pricing.input_cache_read (per-token values).
 *   generic     Any JSON endpoint, described by --config=<file>:
 *               {
 *                 "url": "https://gw.example.com/pricing",
 *                 "method": "GET",
 *                 "headers": { "x-api-key": "..." },
 *                 "apiKeyEnv": "GATEWAY_API_KEY",
 *                 "items": "data",
 *                 "model": "model_name",
 *                 "input": "model_info.input_cost_per_token",
 *                 "output": "model_info.output_cost_per_token",
 *                 "cacheRead": "model_info.cache_read_input_token_cost",
 *                 "cacheWrite": "model_info.cache_creation_input_token_cost",
 *                 "unit": "per_token"
 *               }
 *   static      Read prices from --input=<file>:
 *               { "models": { "<model>": { "miss": 0.098, "out": 0.294,
 *                                          "hit": 0.00294, "write": 0 } } }
 *               (USD per 1M tokens; or { "providers": { ... } } for several
 *               route provider ids at once.)
 *
 * Usage:
 *   node apply-dsh-context-cost-patch.cjs
 *   node apply-dsh-context-cost-patch.cjs --source=openrouter --gateway=https://openrouter.ai --provider=openrouter
 *   node apply-dsh-context-cost-patch.cjs --source=generic --config=price-source.json
 *   node apply-dsh-context-cost-patch.cjs --source=static --input=prices.json --provider=my-gateway
 *
 * Re-run after a dsh-context update. A DSH restart is required for the host
 * plugin to load the patched bundle.
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOME = os.homedir();
const PROFILE_NAME = (function () {
  const prefix = '--profile=';
  for (const arg of process.argv.slice(2)) if (arg.indexOf(prefix) === 0) return arg.slice(prefix.length);
  return 'desktop';
})();
const PROFILE = path.join(HOME, '.dsh', 'profiles', PROFILE_NAME);
const PLUGIN = path.join(PROFILE, 'node_modules', 'dsh-context');
const BUNDLE = path.join(PLUGIN, 'lib', 'index.js');
const BACKUP = BUNDLE + '.dshcost-bak';
const STORAGE = path.join(HOME, '.dsh', 'storages', 'dsh-context');
const DEFAULT_OUT = path.join(STORAGE, 'price-overrides.json');
const CRED = path.join(HOME, '.dsh', '.credentials.yaml');
const PATCH_FILE = path.join(PROFILE, 'cordis.patch.yml');
const MARKER = 'dsh-context-local-price-override';

const argv = process.argv.slice(2);
const hasFlag = function (name) { return argv.indexOf('--' + name) !== -1; };
const getOpt = function (name, def) {
  const prefix = '--' + name + '=';
  for (const arg of argv) if (arg.indexOf(prefix) === 0) return arg.slice(prefix.length);
  return def;
};

const HELP = hasFlag('help');
const SOURCE = getOpt('source', 'litellm');
const NO_PATCH = hasFlag('no-patch');

function fail(message) {
  console.error('FAILED: ' + message);
  process.exit(1);
}

const ESCAPE_RE = new RegExp('[-[\\]{}()*+?.,\\\\^$|#\\s]', 'g');

function readCredential(name) {
  if (!name) return null;
  if (process.env[name]) return process.env[name];
  let text;
  try { text = fs.readFileSync(CRED, 'utf8'); } catch (e) { return null; }
  const escaped = name.replace(ESCAPE_RE, '\\$&');
  const m = new RegExp('(?:^|[\\s{,])' + escaped + ':\\s*(\\S+)').exec(text);
  if (!m) return null;
  return m[1].replace(/^["']/, '').replace(/["',}]$/, '');
}

function readConfig() {
  let text = '';
  try { text = fs.readFileSync(PATCH_FILE, 'utf8'); } catch (e) { return {}; }
  const base = /baseURL:\s*(\S+)/.exec(text);
  const provider = /id:\s*agent-default-model[\s\S]*?provider:\s*([A-Za-z0-9._-]+)/.exec(text);
  const apiKeyEnv = /apiKeyEnv:\s*([A-Za-z0-9_.-]+)/.exec(text);
  return {
    baseURL: base ? base[1].replace(/\/+$/, '').replace(/\/v1$/, '') : null,
    provider: provider ? provider[1] : null,
    apiKeyEnv: apiKeyEnv ? apiKeyEnv[1] : null,
  };
}

const config = readConfig();
const GATEWAY = getOpt('gateway', config.baseURL);
const PROVIDERS = (getOpt('provider', config.provider || ''))
  .split(',').map(function (s) { return s.trim(); }).filter(Boolean);
const API_KEY_ENV = getOpt('api-key-env', config.apiKeyEnv || '');
const OUT = getOpt('out', DEFAULT_OUT);
const MAP_FILE = getOpt('map', null);
const CONFIG_FILE = getOpt('config', null);
const INPUT_FILE = getOpt('input', null);

function escapeCurl(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function curlJson(spec) {
  const lines = ['url = "' + escapeCurl(spec.url) + '"'];
  if (spec.method) lines.push('request = "' + spec.method + '"');
  const headers = Object.assign({}, spec.headers || {});
  if (spec.key) headers.Authorization = 'Bearer ' + spec.key;
  if (!headers.Accept) headers.Accept = 'application/json';
  for (const name of Object.keys(headers)) {
    lines.push('header = "' + escapeCurl(name + ': ' + headers[name]) + '"');
  }
  if (spec.body !== undefined && spec.body !== null) {
    lines.push('data = "' + escapeCurl(spec.body) + '"');
  }
  const res = spawnSync('curl', ['-sS', '--max-time', '120', '--config', '-'], {
    input: lines.join('\n') + '\n',
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  });
  if (res.status !== 0) throw new Error('curl failed: ' + (res.stderr || String(res.status)));
  try { return JSON.parse(res.stdout); }
  catch (e) { throw new Error('response is not JSON: ' + String(res.stdout).slice(0, 200)); }
}

function getPath(obj, dotted) {
  if (!dotted) return obj;
  const parts = String(dotted).split('.');
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined) return undefined;
    if (part === '') continue;
    cur = cur[part];
  }
  return cur;
}

function toNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return null;
}

function rateFromTokens(input, output, cacheRead, cacheWrite, unit) {
  const factor = unit === 'per_1m' ? 1 : 1e6;
  const miss = input === null ? 0 : Number((input * factor).toFixed(9));
  const out = output === null ? 0 : Number((output * factor).toFixed(9));
  const hit = cacheRead === null ? miss : Number((cacheRead * factor).toFixed(9));
  const write = cacheWrite === null ? 0 : Number((cacheWrite * factor).toFixed(9));
  return { miss: miss, out: out, hit: hit, write: write };
}

function putModel(models, name, rate, stats) {
  if (!name) return;
  const existing = models[name];
  if (existing === undefined) { models[name] = rate; return; }
  if (JSON.stringify(existing) !== JSON.stringify(rate)) stats.conflicts.add(name);
}

function parseLitellmItems(items, stats) {
  const models = {};
  const costCandidates = function (entry) {
    const list = [];
    if (entry && typeof entry.model_info === 'object' && entry.model_info !== null) list.push(entry.model_info);
    if (entry && entry.litellm_params && typeof entry.litellm_params === 'object') {
      if (entry.litellm_params.model_info && typeof entry.litellm_params.model_info === 'object') {
        list.push(entry.litellm_params.model_info);
      }
      list.push(entry.litellm_params);
    }
    list.push(entry);
    return list;
  };
  for (const entry of items) {
    if (!entry || typeof entry !== 'object') continue;
    const name = (typeof entry.model_name === 'string' && entry.model_name) ||
      (typeof entry.model_group === 'string' && entry.model_group) ||
      (typeof entry.id === 'string' && entry.id) || null;
    if (!name) continue;
    let cost = null;
    for (const candidate of costCandidates(entry)) {
      if (candidate && (toNumber(candidate.input_cost_per_token) !== null ||
          toNumber(candidate.output_cost_per_token) !== null)) { cost = candidate; break; }
    }
    if (!cost) continue;
    const input = toNumber(cost.input_cost_per_token);
    const output = toNumber(cost.output_cost_per_token);
    if (input === null && output === null) continue;
    const rate = rateFromTokens(input, output,
      toNumber(cost.cache_read_input_token_cost),
      toNumber(cost.cache_creation_input_token_cost), 'per_token');
    putModel(models, name, rate, stats);
  }
  return models;
}

function parseOpenRouterItems(items, stats) {
  const models = {};
  for (const entry of items) {
    if (!entry || typeof entry !== 'object') continue;
    const name = typeof entry.id === 'string' ? entry.id : null;
    if (!name) continue;
    const pricing = entry.pricing;
    if (!pricing || typeof pricing !== 'object') continue;
    const input = toNumber(pricing.prompt);
    const output = toNumber(pricing.completion);
    if (input === null && output === null) continue;
    const rate = rateFromTokens(input, output, toNumber(pricing.input_cache_read),
      toNumber(pricing.input_cache_write), 'per_token');
    putModel(models, name, rate, stats);
  }
  return models;
}

function parseGenericItems(items, cfg, stats) {
  const models = {};
  const unit = cfg.unit === 'per_1m' ? 'per_1m' : 'per_token';
  const list = Array.isArray(items) ? items : (items && typeof items === 'object' ? Object.values(items) : []);
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const name = getPath(entry, cfg.model || 'id');
    if (typeof name !== 'string' || !name) continue;
    const input = toNumber(getPath(entry, cfg.input || 'input'));
    const output = toNumber(getPath(entry, cfg.output || 'output'));
    if (input === null && output === null) continue;
    const rate = rateFromTokens(input, output,
      toNumber(getPath(entry, cfg.cacheRead)),
      toNumber(getPath(entry, cfg.cacheWrite)), unit);
    putModel(models, name, rate, stats);
  }
  return models;
}

function collectLitellm() {
  if (!GATEWAY) throw new Error('no gateway URL (pass --gateway= or configure a pi-ai baseURL)');
  const key = readCredential(API_KEY_ENV);
  const endpoints = ['/v1/model/info', '/model/info', '/v2/model/info', '/model_group/info'];
  const errors = [];
  for (const endpoint of endpoints) {
    try {
      const body = curlJson({ url: GATEWAY + endpoint, key: key });
      const items = Array.isArray(body) ? body : (Array.isArray(body.data) ? body.data : null);
      if (!items || items.length === 0) { errors.push(endpoint + ': no items'); continue; }
      const stats = { conflicts: new Set() };
      const models = parseLitellmItems(items, stats);
      if (Object.keys(models).length === 0) { errors.push(endpoint + ': no pricing'); continue; }
      return { models: models, source: GATEWAY + endpoint, stats: stats };
    } catch (e) {
      errors.push(endpoint + ': ' + e.message);
    }
  }
  throw new Error('no LiteLLM model-info endpoint returned pricing [' + errors.join('; ') + ']');
}

function collectOpenRouter() {
  if (!GATEWAY) throw new Error('no gateway URL (pass --gateway=)');
  const key = readCredential(API_KEY_ENV);
  const endpoints = ['/api/v1/models', '/v1/models'];
  const errors = [];
  for (const endpoint of endpoints) {
    try {
      const body = curlJson({ url: GATEWAY + endpoint, key: key });
      const items = Array.isArray(body) ? body : (Array.isArray(body.data) ? body.data : null);
      if (!items || items.length === 0) { errors.push(endpoint + ': no items'); continue; }
      const stats = { conflicts: new Set() };
      const models = parseOpenRouterItems(items, stats);
      if (Object.keys(models).length === 0) { errors.push(endpoint + ': no pricing'); continue; }
      return { models: models, source: GATEWAY + endpoint, stats: stats };
    } catch (e) {
      errors.push(endpoint + ': ' + e.message);
    }
  }
  throw new Error('no OpenRouter-shaped models endpoint returned pricing [' + errors.join('; ') + ']');
}

function collectGeneric() {
  if (!CONFIG_FILE) throw new Error('--source=generic needs --config=<file>');
  const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  let url = cfg.url;
  if (!url) {
    if (!GATEWAY) throw new Error('generic config needs url or --gateway + path');
    url = GATEWAY + (cfg.path || '');
  }
  const key = cfg.apiKeyEnv ? readCredential(cfg.apiKeyEnv) : readCredential(API_KEY_ENV);
  const body = curlJson({
    url: url,
    method: cfg.method,
    headers: cfg.headers,
    key: key,
    body: cfg.body === undefined ? undefined : JSON.stringify(cfg.body),
  });
  const items = getPath(body, cfg.items || 'data');
  const stats = { conflicts: new Set() };
  const models = parseGenericItems(items, cfg, stats);
  if (Object.keys(models).length === 0) throw new Error('generic source parsed no priced models');
  return { models: models, source: url, stats: stats };
}

function collectStatic() {
  if (!INPUT_FILE) throw new Error('--source=static needs --input=<file>');
  const doc = JSON.parse(fs.readFileSync(INPUT_FILE, 'utf8'));
  if (doc && doc.providers && typeof doc.providers === 'object') {
    return { providers: doc.providers, source: INPUT_FILE, stats: { conflicts: new Set() } };
  }
  if (doc && doc.models && typeof doc.models === 'object') {
    return { models: doc.models, source: INPUT_FILE, stats: { conflicts: new Set() } };
  }
  throw new Error('static input must contain "models" or "providers"');
}

function loadMap() {
  if (!MAP_FILE) return null;
  const doc = JSON.parse(fs.readFileSync(MAP_FILE, 'utf8'));
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('--map file must be a JSON object');
  return doc;
}

function renameModels(models, mapping) {
  if (!mapping) return models;
  const out = {};
  for (const name of Object.keys(models)) {
    const target = typeof mapping[name] === 'string' ? mapping[name] : name;
    out[target] = models[name];
  }
  return out;
}

function buildDocument(collected) {
  let providers;
  if (collected.providers) {
    providers = collected.providers;
  } else {
    const mapping = loadMap();
    const models = renameModels(collected.models, mapping);
    providers = {};
    for (const provider of PROVIDERS) providers[provider] = { models: models };
  }
  return {
    format: 1,
    fetchedAt: Date.now(),
    source: collected.source,
    providers: providers,
  };
}

function writeDocument(doc) {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(doc, null, 2) + '\n');
  let modelCount = 0;
  for (const provider of Object.keys(doc.providers)) {
    modelCount += Object.keys(doc.providers[provider].models || {}).length;
  }
  return modelCount;
}

function patchBundle() {
  let src = fs.readFileSync(BUNDLE, 'utf8');
  if (src.indexOf(MARKER) !== -1) return 'already-patched';
  if (!fs.existsSync(BACKUP)) fs.copyFileSync(BUNDLE, BACKUP);

  const helper = 'L=async()=>{/*' + MARKER + '*/try{' +
    'if(a===null||l.book===null)return;' +
    "let ov=await o.read(a.slice(0,Math.max(a.lastIndexOf('/'),a.lastIndexOf('\\\\'))+1)+'price-overrides.json');" +
    'let doc=I(JSON.parse(ov));' +
    'if(doc===null||doc.format!==1)return;' +
    'let provs=I(doc.providers);' +
    'if(provs===null)return;' +
    "let num=x=>typeof x==='number'&&Number.isFinite(x)&&x>=0?x:null;" +
    'for(let pk of Object.keys(provs)){' +
    'let pv=I(provs[pk]);' +
    'if(pv===null)continue;' +
    'let ms=I(pv.models);' +
    'if(ms===null)continue;' +
    'let row=l.book.prices[pk]??(l.book.prices[pk]={});' +
    'for(let mk of Object.keys(ms)){' +
    'let mm=I(ms[mk]);' +
    'if(mm===null)continue;' +
    'let miss=num(mm.miss),out=num(mm.out);' +
    'if(miss===null||out===null)continue;' +
    'row[mk]={hit:num(mm.hit)??miss,miss:miss,write:num(mm.write)??0,out:out}' +
    '}' +
    '}' +
    '}catch{}},';

  const anchor1 = 'p=e=>e!==0&&n()-e<r,';
  const anchor2 = 'l.book=a,l.failed=!1,c.at=i,l.version++';
  const anchor3 = 'l.book=t,l.failed=!1,c.at=n(),l.version++,_(e,c.at)';

  const count = function (needle) { return src.split(needle).length - 1; };
  for (const pair of [[anchor1, 1], [anchor2, 1], [anchor3, 1]]) {
    if (count(pair[0]) !== pair[1]) throw new Error('anchor count mismatch: ' + pair[0] + ' -> ' + count(pair[0]));
  }

  src = src.replace(anchor1, anchor1 + helper);
  src = src.replace(anchor2, anchor2 + ',await L()');
  src = src.replace(anchor3, 'l.book=t,l.failed=!1,c.at=n(),l.version++,await L(),_(e,c.at)');
  fs.writeFileSync(BUNDLE, src);
  return 'patched';
}

function printHelp() {
  const lines = [
    'apply-dsh-context-cost-patch.cjs  (v2)',
    '',
    'Options:',
    '  --source=litellm|openrouter|generic|static   price source (default: litellm)',
    '  --provider=<id[,id2]>                        dsh route provider id(s)',
    '  --gateway=<base URL>                         gateway base URL (default: pi-ai baseURL minus /v1)',
    '  --api-key-env=<NAME>                         credential/env name for the bearer key',
    '  --config=<file>                              generic source config JSON',
    '  --input=<file>                               static prices JSON',
    '  --map=<file>                                 gateway-model -> dsh-model renames',
    '  --profile=<name>                             dsh profile name (default: desktop)',
    '  --out=<file>                                 output price-overrides.json path',
    '  --no-patch                                   only regenerate prices, do not patch the plugin',
    '  --help',
    '',
    'Examples:',
    '  node apply-dsh-context-cost-patch.cjs',
    '  node apply-dsh-context-cost-patch.cjs --source=openrouter --gateway=https://openrouter.ai --provider=openrouter',
    '  node apply-dsh-context-cost-patch.cjs --source=generic --config=price-source.json',
    '  node apply-dsh-context-cost-patch.cjs --source=static --input=prices.json --provider=my-gateway',
  ];
  console.log(lines.join('\n'));
}

function main() {
  if (HELP) { printHelp(); return; }
  const valid = ['litellm', 'openrouter', 'generic', 'static'];
  if (valid.indexOf(SOURCE) === -1) fail('unknown --source=' + SOURCE + ' (expected ' + valid.join('|') + ')');
  if (PROVIDERS.length === 0) fail('no provider id resolved (pass --provider=)');

  console.log('source:   ' + SOURCE);
  console.log('gateway:  ' + (GATEWAY || '(none)'));
  console.log('provider: ' + PROVIDERS.join(', '));

  let collected;
  if (SOURCE === 'litellm') collected = collectLitellm();
  else if (SOURCE === 'openrouter') collected = collectOpenRouter();
  else if (SOURCE === 'generic') collected = collectGeneric();
  else collected = collectStatic();

  const doc = buildDocument(collected);
  const modelCount = writeDocument(doc);
  console.log('prices:   ' + modelCount + ' model entries -> ' + OUT);
  if (collected.stats && collected.stats.conflicts.size > 0) {
    const names = Array.from(collected.stats.conflicts).slice(0, 10);
    console.log('warning:  ' + collected.stats.conflicts.size + ' model(s) had conflicting prices; kept the first (' + names.join(', ') + ')');
  }

  if (NO_PATCH) { console.log('bundle:   skipped (--no-patch)'); return; }
  const result = patchBundle();
  console.log('bundle:   ' + result + ' -> ' + BUNDLE);
  if (result === 'patched') console.log('backup:   ' + BACKUP);
  console.log('');
  console.log('Restart DeepSeek Harness to load the patched dsh-context host bundle.');
}

try {
  main();
} catch (err) {
  fail(err && err.message ? err.message : String(err));
}
