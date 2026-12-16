import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse as parseJS } from 'acorn';
import { parse as parseHTML } from 'parse5';
import '../../browser-extension/messages.js';
import nodeMessages from '../../messages.zh-CN.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const webMessages = globalThis.openBrowserChinese;
const read = file => readFile(path.join(root, file), 'utf8');
const humanText = value => typeof value === 'string' && /\p{L}/u.test(value);
const literal = node => node?.type === 'Literal' ? node.value :
  node?.type === 'TemplateLiteral' && !node.expressions.length ? node.quasis[0].value.cooked : undefined;
const fields = text => (text.match(/\{\d+\}|%@/g) || []).sort().join(' ');
const sameText = (source, value) => source.trim() === value.trim();
// Product names, the default agent name and language autonyms are intentional.
const invariant = new Set(['open-browser', 'Open Browser', 'Agent', 'English', '简体中文']);

export function checkSource(file, source, catalogue) {
  const errors = [];
  const requireMessage = (value, line) => {
    if (typeof value !== 'string') return;
    const translated = Object.hasOwn(catalogue, value) ? catalogue[value] : undefined;
    if (typeof translated !== 'string' || !translated.trim() || (humanText(value) && sameText(value, translated) && !invariant.has(value)))
      errors.push(file + ':' + line + ' missing translation for ' + JSON.stringify(value));
    else if (fields(value) !== fields(translated))
      errors.push(file + ':' + line + ' different placeholders for ' + JSON.stringify(value));
  };
  const unmarked = (value, line) => {
    if (humanText(value) && !invariant.has(value))
      errors.push(file + ':' + line + ' unmarked interface text ' + JSON.stringify(value));
  };
  if (file.endsWith('.html')) {
    function visit(node) {
      if (['script','style'].includes(node.tagName)) return;
      const attrs = Object.fromEntries((node.attrs || []).map(({name,value}) => [name,value]));
      const line = node.sourceCodeLocation?.startLine;
      const marked = (attrs['data-i18n-attrs'] || '').split(/\s+/).filter(Boolean);
      for (const name of marked) {
        if (!Object.hasOwn(attrs, name)) errors.push(file + ':' + line + ' missing marked attribute ' + name);
        else requireMessage(attrs[name], line);
      }
      for (const name of ['title','placeholder','aria-label','alt', ...(node.tagName === 'input' ? ['value'] : [])]) {
        const value = attrs[name];
        if (marked.includes(name) || !value || /^(https?:\/\/\S+|account\.password)$/.test(value)) continue;
        unmarked(value, line);
      }
      for (const child of node.childNodes || []) {
        if (child.nodeName === '#text') {
          const value = child.value.trim();
          if (value && Object.hasOwn(attrs, 'data-i18n')) requireMessage(value, line);
          else unmarked(value, line);
        } else visit(child);
      }
    }
    visit(parseHTML(source, {sourceCodeLocationInfo:true}));
  } else {
    const web = file.startsWith('browser-extension/') || file === 'studio/studio.js';
    function visit(node) {
      if (!node || typeof node !== 'object') return;
      const line = node.loc?.start.line;
      if (node.type === 'CallExpression') {
        const name = node.callee.name || node.callee.property?.name;
        if (name === 't') requireMessage(literal(node.arguments[0]), line);
        if (name === 'messageLabels') for (const prop of node.arguments[0]?.properties || []) requireMessage(literal(prop.value), line);
        if (web && name === 'setAttribute' && ['title','aria-label','placeholder','alt'].includes(literal(node.arguments[0])))
          unmarked(literal(node.arguments[1]), line);
      }
      if (web && node.type === 'AssignmentExpression' && ['textContent','innerText','placeholder','title','ariaLabel'].includes(node.left.property?.name))
        unmarked(literal(node.right), line);
      if (file === 'api-contract.mjs' && node.type === 'CallExpression' && ['register','group'].includes(node.callee.name)) {
        const definitions = node.arguments[node.callee.name === 'group' ? 2 : 0];
        if (definitions.type === 'ObjectExpression')
          for (const prop of definitions.properties) requireMessage(literal(prop.value.elements[0]), prop.loc.start.line);
      }
      // These catalogues also contain protocol schema literals or non-text badge styles.
      if (node.type === 'VariableDeclarator' && node.init?.type === 'ObjectExpression') {
        if (file === 'browser-extension/tab-action.js' && node.id.name === 'actionStates')
          for (const prop of node.init.properties) for (const index of [0,2]) {
            const value = literal(prop.value.elements[index]);
            if (humanText(value)) requireMessage(value, prop.loc.start.line);
          }
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(visit);
        else if (value?.type) visit(value);
      }
    }
    visit(parseJS(source, {ecmaVersion:'latest',sourceType:'module',locations:true}));
  }
  return errors;
}

export function sourceHash(text) {
  return createHash('sha256').update(text.replace(/\r\n?/g, '\n')).digest('hex');
}
export function checkSkillTranslation(source, translated, file) {
  const hash = sourceHash(source);
  const markers = [...translated.matchAll(/^<!-- source-sha256: ([a-f0-9]{64}) -->$/gm)];
  return markers.length === 1 && markers[0][1] === hash ? [] :
    [file + ' is stale. Review its English source and record source-sha256: ' + hash];
}

async function sourceFiles(dir = '') {
  const result = [];
  for (const entry of await readdir(path.join(root,dir), {withFileTypes:true})) {
    const file = dir ? dir + '/' + entry.name : entry.name;
    if (entry.isDirectory()) {
      if (dir || ['browser-extension','studio','desktop','skills','hosted'].includes(entry.name))
        result.push(...await sourceFiles(file));
    } else if (/\.(?:m?js|html|m|h)$/.test(file) && !file.endsWith('.test.mjs')) result.push(file);
  }
  return result;
}
async function checkAll() {
  const errors = [];
  const messages = {...webMessages, ...nodeMessages};
  const native = [];
  for (const lang of ['en','zh-Hans']) {
    const file = 'desktop/' + lang + '.lproj/Localizable.strings';
    const pairs = [...(await read(file)).matchAll(/^\s*("(?:[^"\\]|\\.)*")\s*=\s*("(?:[^"\\]|\\.)*");/gm)];
    const table = new Map(pairs.map(([,key,value]) => [JSON.parse(key), JSON.parse(value)]));
    if (table.size !== pairs.length) errors.push(file + ' contains duplicate keys');
    for (const [key,value] of table) {
      if (!value.trim() || fields(key) !== fields(value) || (lang === 'en' && key !== value))
        errors.push(file + ' invalid translation for ' + key);
    }
    native.push(table);
  }
  for (const key of new Set([...native[0].keys(), ...native[1].keys()]))
    if (native.some(table => !table.has(key))) errors.push('Native catalogues differ for ' + key);
  for (const file of await sourceFiles()) {
    const source = await read(file);
    if (/\.[mh]$/.test(file)) {
      for (const [,quoted] of source.matchAll(/OBLocalizedString\(\s*@("(?:[^"\\]|\\.)*")\s*\)/g)) {
        const key = JSON.parse(quoted);
        if (native.some(table => !table.has(key))) errors.push(file + ' missing native translation for ' + key);
      }
    } else {
      const web = file.startsWith('browser-extension/') || file === 'studio/studio.js' || file.endsWith('.html');
      errors.push(...checkSource(file, source, web ? webMessages : messages));
    }
  }
  const manifest = await read('browser-extension/manifest.json');
  const metadata = JSON.parse(manifest);
  for (const value of [metadata.name, metadata.description, metadata.action.default_title]) {
    if (!invariant.has(value) && !/^__MSG_\w+__$/.test(value)) errors.push('Unlocalized extension manifest text ' + value);
  }
  const catalogs = await Promise.all(['en','zh_CN'].map(async lang =>
    JSON.parse(await read('browser-extension/_locales/' + lang + '/messages.json'))));
  const manifestIds = [...manifest.matchAll(/__MSG_(\w+)__/g)].map(match => match[1]);
  for (const key of new Set([...manifestIds, ...catalogs.flatMap(Object.keys)])) {
    if (catalogs.some(table => !table[key]?.message?.trim())) errors.push('Missing extension manifest translation for ' + key);
    else if (sameText(catalogs[0][key].message, catalogs[1][key].message) && !invariant.has(catalogs[0][key].message))
      errors.push('Identical English and Chinese extension manifest text for ' + key);
  }
  const skill = 'skills/open-browser/';
  const pairs = [['SKILL.md','SKILL.zh-CN.md']];
  const references = await readdir(path.join(root,skill,'references'));
  for (const name of new Set(references.filter(n => n.endsWith('.md')).map(n => n.replace(/(?:\.en)?\.md$/, ''))))
    pairs.push(['references/' + name + '.en.md','references/' + name + '.md']);
  for (const [english,chinese] of pairs)
    errors.push(...checkSkillTranslation(await read(skill + english), await read(skill + chinese), skill + chinese));
  return errors;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const errors = await checkAll();
  if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1; }
  else console.log('UI translations and Skill source hashes are current.');
}
