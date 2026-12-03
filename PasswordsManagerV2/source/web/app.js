// bulk-entries.js
const bulkEntriesModule = (() => {
  function bulkEdit(doc, ids, field, value) {
    if (!ids.length || ids.some(id => !Object.hasOwn(doc.entries, id))) throw new Error('Выберите существующие записи.');
    if (field === 'category') {
      if (value !== null && !Object.hasOwn(doc.categories, value)) throw new Error('Категория не найдена.');
    } else if (field === 'color') {
      if (value !== null && (typeof value !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(value))) throw new Error('Некорректный цвет записи.');
    } else throw new Error('Неизвестное свойство записи.');
    const timestamp = new Date().toISOString();
    for (const id of new Set(ids)) {
      if (field === 'color' && value === null) delete doc.entries[id].color;
      else doc.entries[id][field] = value;
      doc.entries[id].updated_at = timestamp;
    }
  }

  return { bulkEdit };
})();

// additional-fields.js
const additionalFieldsModule = (() => {
  const EXTRA_FIELDS = ['email', 'phone', 'username', 'site', 'password', 'second_password'];
  const FIELD_LABELS = {title:'Название', site:'Сайт', username:'Логин', email:'Почта', phone:'Телефон', password:'Пароль', second_password:'Второй пароль (2FA)', note:'Заметка'};
  function additionalFields(record) {
    const result = structuredClone(record.additional_fields || {});
    if (record.old_passwords) (result.password ||= []).unshift(record.old_passwords);
    return result;
  }
  function migrateOldPasswords(doc) {
    for (const record of [...Object.values(doc.entries), ...Object.values(doc.drafts)]) {
      if (record.old_passwords) { record.additional_fields = additionalFields(record); record.old_passwords = ''; }
    }
    return doc;
  }
  function splitPasswords(text) {
    const values = text.split(/\r\n|[\r\n]/).filter(value => value.length);
    if (!values.length) throw new Error('В буфере обмена нет паролей.');
    if (values.length > 1000 || values.some(value => [...value].length > 100000)) throw new Error('Можно вставить до 1000 паролей, каждый до 100000 символов.');
    return values;
  }

  function nextPasswordNumber(doc) {
    const values = Object.values(doc.entries).filter(entry => entry.entry_type === 'password' && !entry.deleted_at)
      .map(entry => entry.note.trim()).filter(note => /^[0-9]{1,15}$/.test(note)).map(Number);
    return values.reduce((maximum, value) => Math.max(maximum, value), 0) + 1;
  }

  return { EXTRA_FIELDS, FIELD_LABELS, additionalFields, migrateOldPasswords, splitPasswords, nextPasswordNumber };
})();

// categories.js
const categoriesModule = (() => {
  // Category hierarchy shared by the UI, document validation and sync projection.
  function descendants(doc, id) {
    const result = new Set([id]), children = new Map(), pending = [id];
    for (const [child, parent] of Object.entries(doc.category_parents || {})) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(child);
    }
    while (pending.length) for (const child of children.get(pending.pop()) || []) if (!result.has(child)) { result.add(child); pending.push(child); }
    return result;
  }
  function categoryRows(doc) {
    const children = new Map();
    for (const id of Object.keys(doc.categories)) {
      const parent = doc.category_parents?.[id] || null;
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(id);
    }
    const pending = (children.get(null) || []).toReversed().map(id => [id, 0, '']), rows = [];
    while (pending.length) {
      const [id, depth, prefix] = pending.pop(), name = doc.categories[id], path = prefix + name;
      rows.push({id, name, depth, path});
      for (const child of (children.get(id) || []).toReversed()) pending.push([child, depth + 1, path + ' / ']);
    }
    return rows;
  }
  function visibleCategoryRows(doc, collapsed = new Set()) {
    const hidden = new Set(), parents = doc.category_parents || {}, hasChildren = new Set(Object.values(parents));
    return categoryRows(doc).filter(row => {
      if (collapsed.has(parents[row.id]) || hidden.has(parents[row.id])) { hidden.add(row.id); return false; }
      row.hasChildren = hasChildren.has(row.id); row.collapsed = collapsed.has(row.id);
      return true;
    });
  }
  function moveCategory(doc, id, parent = null) {
    if (!Object.hasOwn(doc.categories, id) || (parent !== null && !Object.hasOwn(doc.categories, parent))) throw new Error('Категория не найдена.');
    if (descendants(doc, id).has(parent)) throw new Error('Категорию нельзя поместить внутрь неё самой или её подкатегории.');
    doc.category_parents ??= {};
    if (parent === null) delete doc.category_parents[id]; else doc.category_parents[id] = parent;
  }
  function validateParents(doc) {
    const parents = doc.category_parents;
    if (!parents || typeof parents !== 'object' || Array.isArray(parents)) throw new Error('Некорректная иерархия категорий.');
    for (const [id, initialParent] of Object.entries(parents)) {
      if (!Object.hasOwn(doc.categories, id) || typeof initialParent !== 'string' || !Object.hasOwn(doc.categories, initialParent)) throw new Error('Родительская категория не найдена.');
      const seen = new Set([id]); let parent = initialParent;
      while (parent !== undefined) {
        if (seen.has(parent)) throw new Error('Категорию нельзя поместить внутрь неё самой или её подкатегории.');
        seen.add(parent); parent = parents[parent];
      }
    }
  }
  function normalizeParents(doc) {
    const parents = Object.fromEntries(Object.entries(doc.category_parents || {}).filter(([id, parent]) => id !== parent && Object.hasOwn(doc.categories, id) && Object.hasOwn(doc.categories, parent)));
    const cyclic = new Set();
    for (let id of Object.keys(parents).sort()) {
      const chain = [], positions = new Map();
      while (Object.hasOwn(parents, id)) {
        if (positions.has(id)) { for (const member of chain.slice(positions.get(id))) cyclic.add(member); break; }
        positions.set(id, chain.length); chain.push(id); id = parents[id];
      }
    }
    doc.category_parents = Object.fromEntries(Object.entries(parents).filter(([id]) => !cyclic.has(id)));
    return doc;
  }
  function removeCategory(doc, id) {
    const parent = doc.category_parents?.[id];
    delete doc.categories[id]; delete doc.category_parents?.[id]; delete doc.settings.category_colors?.[id];
    for (const [child, currentParent] of Object.entries(doc.category_parents || {})) if (currentParent === id) {
      if (parent) doc.category_parents[child] = parent; else delete doc.category_parents[child];
    }
    for (const entry of Object.values(doc.entries)) if (entry.category === id) { entry.category = null; entry.updated_at = new Date().toISOString(); }
    for (const draft of Object.values(doc.drafts)) if (draft.category === id) draft.category = null;
  }

  return { descendants, categoryRows, visibleCategoryRows, moveCategory, validateParents, normalizeParents, removeCategory };
})();

// entry-order.js
const entryOrderModule = (() => {
  const { categoryRows } = categoriesModule;

  function sortEntries(entries, order = 'title', doc = {categories:{}}) {
    const paths = new Map(categoryRows(doc).map(row => [row.id, row.path]));
    const category = entry => paths.get(entry.category) || (entry.entry_type === 'password' ? 'Прочие пароли' : 'Без категории');
    return [...entries].sort((a, b) =>
      (order === 'category' ? category(a).localeCompare(category(b), 'ru', {sensitivity:'base'}) : 0) ||
      (order === 'updated' ? b.updated_at.localeCompare(a.updated_at) : 0) ||
      a.title.localeCompare(b.title, 'ru', { sensitivity: 'base' }) || a.id.localeCompare(b.id));
  }

  function savedEntryOrder() {
    try { const value = localStorage.getItem('pm-entry-sort'); return ['updated', 'category'].includes(value) ? value : 'title'; }
    catch { return 'title'; }
  }

  function rememberEntryOrder(order) {
    try { localStorage.setItem('pm-entry-sort', ['updated', 'category'].includes(order) ? order : 'title'); }
    catch { /* Sorting remains available when browser storage is disabled. */ }
  }

  return { sortEntries, savedEntryOrder, rememberEntryOrder };
})();

// vendor/hash-wasm.js
const hashWasmModule = (() => {
  /*!
   * hash-wasm (https://www.npmjs.com/package/hash-wasm)
   * (c) Dani Biro
   * @license MIT
   */

  var name$l = "adler32";
  var data$l = "AGFzbQEAAAABDANgAAF/YAAAYAF/AAMHBgABAgEAAgUEAQECAgYOAn8BQYCJBQt/AEGACAsHcAgGbWVtb3J5AgAOSGFzaF9HZXRCdWZmZXIAAAlIYXNoX0luaXQAAQtIYXNoX1VwZGF0ZQACCkhhc2hfRmluYWwAAw1IYXNoX0dldFN0YXRlAAQOSGFzaF9DYWxjdWxhdGUABQpTVEFURV9TSVpFAwEK6wkGBQBBgAkLCgBBAEEBNgKECAvjCAEHf0EAKAKECCIBQf//A3EhAiABQRB2IQMCQAJAIABBAUcNACACQQAtAIAJaiIBQY+AfGogASABQfD/A0sbIgEgA2oiBEEQdCIFQYCAPGogBSAEQfD/A0sbIAFyIQEMAQsCQAJAAkACQAJAIABBEEkNAEGACSEGIABBsCtJDQFBgAkhBgNAQQAhBQNAIAYgBWoiASgCACIEQf8BcSACaiICIANqIAIgBEEIdkH/AXFqIgJqIAIgBEEQdkH/AXFqIgJqIAIgBEEYdmoiAmogAiABQQRqKAIAIgRB/wFxaiICaiACIARBCHZB/wFxaiICaiACIARBEHZB/wFxaiICaiACIARBGHZqIgJqIAIgAUEIaigCACIEQf8BcWoiAmogAiAEQQh2Qf8BcWoiAmogAiAEQRB2Qf8BcWoiAmogAiAEQRh2aiIEaiAEIAFBDGooAgAiAUH/AXFqIgRqIAQgAUEIdkH/AXFqIgRqIAQgAUEQdkH/AXFqIgRqIAQgAUEYdmoiAmohAyAFQRBqIgVBsCtHDQALIANB8f8DcCEDIAJB8f8DcCECIAZBsCtqIQYgAEHQVGoiAEGvK0sNAAsgAEUNBCAAQQ9LDQEMAgsCQCAARQ0AAkACQCAAQQNxIgUNAEGACSEBIAAhBAwBCyAAQXxxIQRBACEBA0AgAiABQYAJai0AAGoiAiADaiEDIAUgAUEBaiIBRw0ACyAFQYAJaiEBCyAAQQRJDQADQCACIAEtAABqIgUgAS0AAWoiBiABLQACaiIAIAFBA2otAABqIgIgACAGIAUgA2pqamohAyABQQRqIQEgBEF8aiIEDQALCyACQY+AfGogAiACQfD/A0sbIANB8f8DcEEQdHIhAQwECwNAIAYoAgAiAUH/AXEgAmoiBCADaiAEIAFBCHZB/wFxaiIEaiAEIAFBEHZB/wFxaiIEaiAEIAFBGHZqIgRqIAQgBkEEaigCACIBQf8BcWoiBGogBCABQQh2Qf8BcWoiBGogBCABQRB2Qf8BcWoiBGogBCABQRh2aiIEaiAEIAZBCGooAgAiAUH/AXFqIgRqIAQgAUEIdkH/AXFqIgRqIAQgAUEQdkH/AXFqIgRqIAQgAUEYdmoiBGogBCAGQQxqKAIAIgFB/wFxaiIEaiAEIAFBCHZB/wFxaiIEaiAEIAFBEHZB/wFxaiIEaiAEIAFBGHZqIgJqIQMgBkEQaiEGIABBcGoiAEEPSw0ACyAARQ0BCyAAQX9qIQcCQCAAQQNxIgVFDQAgAEF8cSEAIAUhBCAGIQEDQCACIAEtAABqIgIgA2ohAyABQQFqIQEgBEF/aiIEDQALIAYgBWohBgsgB0EDSQ0AA0AgAiAGLQAAaiIBIAYtAAFqIgQgBi0AAmoiBSAGQQNqLQAAaiICIAUgBCABIANqampqIQMgBkEEaiEGIABBfGoiAA0ACwsgA0Hx/wNwIQMgAkHx/wNwIQILIAIgA0EQdHIhAQtBACABNgKECAsxAQF/QQBBACgChAgiAEEYdCAAQYD+A3FBCHRyIABBCHZBgP4DcSAAQRh2cnI2AoAJCwUAQYQICzsAQQBBATYChAggABACQQBBACgChAgiAEEYdCAAQYD+A3FBCHRyIABBCHZBgP4DcSAAQRh2cnI2AoAJCwsVAgBBgAgLBAQAAAAAQYQICwQBAAAA";
  var hash$l = "02ddbd17";
  var wasmJson$l = {
  	name: name$l,
  	data: data$l,
  	hash: hash$l
  };

  /******************************************************************************
  Copyright (c) Microsoft Corporation.

  Permission to use, copy, modify, and/or distribute this software for any
  purpose with or without fee is hereby granted.

  THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
  REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY
  AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
  INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
  LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
  OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
  PERFORMANCE OF THIS SOFTWARE.
  ***************************************************************************** */
  /* global Reflect, Promise, SuppressedError, Symbol, Iterator */


  function __awaiter(thisArg, _arguments, P, generator) {
      function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
      return new (P || (P = Promise))(function (resolve, reject) {
          function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
          function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
          function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
          step((generator = generator.apply(thisArg, _arguments || [])).next());
      });
  }

  typeof SuppressedError === "function" ? SuppressedError : function (error, suppressed, message) {
      var e = new Error(message);
      return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
  };

  class Mutex {
      constructor() {
          this.mutex = Promise.resolve();
      }
      lock() {
          let begin = () => { };
          this.mutex = this.mutex.then(() => new Promise(begin));
          return new Promise((res) => {
              begin = res;
          });
      }
      dispatch(fn) {
          return __awaiter(this, void 0, void 0, function* () {
              const unlock = yield this.lock();
              try {
                  return yield Promise.resolve(fn());
              }
              finally {
                  unlock();
              }
          });
      }
  }

  var _a;
  function getGlobal() {
      if (typeof globalThis !== "undefined")
          return globalThis;
      if (typeof self !== "undefined")
          return self;
      if (typeof window !== "undefined")
          return window;
      return global;
  }
  const globalObject = getGlobal();
  const nodeBuffer = (_a = globalObject.Buffer) !== null && _a !== void 0 ? _a : null;
  const textEncoder = globalObject.TextEncoder
      ? new globalObject.TextEncoder()
      : null;
  function intArrayToString(arr, len) {
      return String.fromCharCode(...arr.subarray(0, len));
  }
  function hexCharCodesToInt(a, b) {
      return ((((a & 0xf) + ((a >> 6) | ((a >> 3) & 0x8))) << 4) |
          ((b & 0xf) + ((b >> 6) | ((b >> 3) & 0x8))));
  }
  function writeHexToUInt8(buf, str) {
      const size = str.length >> 1;
      for (let i = 0; i < size; i++) {
          const index = i << 1;
          buf[i] = hexCharCodesToInt(str.charCodeAt(index), str.charCodeAt(index + 1));
      }
  }
  function hexStringEqualsUInt8(str, buf) {
      if (str.length !== buf.length * 2) {
          return false;
      }
      for (let i = 0; i < buf.length; i++) {
          const strIndex = i << 1;
          if (buf[i] !==
              hexCharCodesToInt(str.charCodeAt(strIndex), str.charCodeAt(strIndex + 1))) {
              return false;
          }
      }
      return true;
  }
  const alpha = "a".charCodeAt(0) - 10;
  const digit = "0".charCodeAt(0);
  function getDigestHex(tmpBuffer, input, hashLength) {
      let p = 0;
      for (let i = 0; i < hashLength; i++) {
          let nibble = input[i] >>> 4;
          tmpBuffer[p++] = nibble > 9 ? nibble + alpha : nibble + digit;
          nibble = input[i] & 0xf;
          tmpBuffer[p++] = nibble > 9 ? nibble + alpha : nibble + digit;
      }
      return String.fromCharCode.apply(null, tmpBuffer);
  }
  const getUInt8Buffer = nodeBuffer !== null
      ? (data) => {
          if (typeof data === "string") {
              const buf = nodeBuffer.from(data, "utf8");
              return new Uint8Array(buf.buffer, buf.byteOffset, buf.length);
          }
          if (nodeBuffer.isBuffer(data)) {
              return new Uint8Array(data.buffer, data.byteOffset, data.length);
          }
          if (ArrayBuffer.isView(data)) {
              return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          }
          throw new Error("Invalid data type!");
      }
      : (data) => {
          if (typeof data === "string") {
              return textEncoder.encode(data);
          }
          if (ArrayBuffer.isView(data)) {
              return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          }
          throw new Error("Invalid data type!");
      };
  const base64Chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const base64Lookup = new Uint8Array(256);
  for (let i = 0; i < base64Chars.length; i++) {
      base64Lookup[base64Chars.charCodeAt(i)] = i;
  }
  function encodeBase64(data, pad = true) {
      const len = data.length;
      const extraBytes = len % 3;
      const parts = [];
      const len2 = len - extraBytes;
      for (let i = 0; i < len2; i += 3) {
          const tmp = ((data[i] << 16) & 0xff0000) +
              ((data[i + 1] << 8) & 0xff00) +
              (data[i + 2] & 0xff);
          const triplet = base64Chars.charAt((tmp >> 18) & 0x3f) +
              base64Chars.charAt((tmp >> 12) & 0x3f) +
              base64Chars.charAt((tmp >> 6) & 0x3f) +
              base64Chars.charAt(tmp & 0x3f);
          parts.push(triplet);
      }
      if (extraBytes === 1) {
          const tmp = data[len - 1];
          const a = base64Chars.charAt(tmp >> 2);
          const b = base64Chars.charAt((tmp << 4) & 0x3f);
          parts.push(`${a}${b}`);
          if (pad) {
              parts.push("==");
          }
      }
      else if (extraBytes === 2) {
          const tmp = (data[len - 2] << 8) + data[len - 1];
          const a = base64Chars.charAt(tmp >> 10);
          const b = base64Chars.charAt((tmp >> 4) & 0x3f);
          const c = base64Chars.charAt((tmp << 2) & 0x3f);
          parts.push(`${a}${b}${c}`);
          if (pad) {
              parts.push("=");
          }
      }
      return parts.join("");
  }
  function getDecodeBase64Length(data) {
      let bufferLength = Math.floor(data.length * 0.75);
      const len = data.length;
      if (data[len - 1] === "=") {
          bufferLength -= 1;
          if (data[len - 2] === "=") {
              bufferLength -= 1;
          }
      }
      return bufferLength;
  }
  function decodeBase64(data) {
      const bufferLength = getDecodeBase64Length(data);
      const len = data.length;
      const bytes = new Uint8Array(bufferLength);
      let p = 0;
      for (let i = 0; i < len; i += 4) {
          const encoded1 = base64Lookup[data.charCodeAt(i)];
          const encoded2 = base64Lookup[data.charCodeAt(i + 1)];
          const encoded3 = base64Lookup[data.charCodeAt(i + 2)];
          const encoded4 = base64Lookup[data.charCodeAt(i + 3)];
          bytes[p] = (encoded1 << 2) | (encoded2 >> 4);
          p += 1;
          bytes[p] = ((encoded2 & 15) << 4) | (encoded3 >> 2);
          p += 1;
          bytes[p] = ((encoded3 & 3) << 6) | (encoded4 & 63);
          p += 1;
      }
      return bytes;
  }

  const MAX_HEAP = 16 * 1024;
  const WASM_FUNC_HASH_LENGTH = 4;
  const wasmMutex = new Mutex();
  const wasmModuleCache = new Map();
  function WASMInterface(binary, hashLength) {
      return __awaiter(this, void 0, void 0, function* () {
          let wasmInstance = null;
          let memoryView = null;
          let initialized = false;
          if (typeof WebAssembly === "undefined") {
              throw new Error("WebAssembly is not supported in this environment!");
          }
          const writeMemory = (data, offset = 0) => {
              memoryView.set(data, offset);
          };
          const getMemory = () => memoryView;
          const getExports = () => wasmInstance.exports;
          const setMemorySize = (totalSize) => {
              wasmInstance.exports.Hash_SetMemorySize(totalSize);
              const arrayOffset = wasmInstance.exports.Hash_GetBuffer();
              const memoryBuffer = wasmInstance.exports.memory.buffer;
              memoryView = new Uint8Array(memoryBuffer, arrayOffset, totalSize);
          };
          const getStateSize = () => {
              const view = new DataView(wasmInstance.exports.memory.buffer);
              const stateSize = view.getUint32(wasmInstance.exports.STATE_SIZE, true);
              return stateSize;
          };
          const loadWASMPromise = wasmMutex.dispatch(() => __awaiter(this, void 0, void 0, function* () {
              if (!wasmModuleCache.has(binary.name)) {
                  const asm = decodeBase64(binary.data);
                  const promise = WebAssembly.compile(asm);
                  wasmModuleCache.set(binary.name, promise);
              }
              const module = yield wasmModuleCache.get(binary.name);
              wasmInstance = yield WebAssembly.instantiate(module, {
              // env: {
              //   emscripten_memcpy_big: (dest, src, num) => {
              //     const memoryBuffer = wasmInstance.exports.memory.buffer;
              //     const memView = new Uint8Array(memoryBuffer, 0);
              //     memView.set(memView.subarray(src, src + num), dest);
              //   },
              //   print_memory: (offset, len) => {
              //     const memoryBuffer = wasmInstance.exports.memory.buffer;
              //     const memView = new Uint8Array(memoryBuffer, 0);
              //     console.log('print_int32', memView.subarray(offset, offset + len));
              //   },
              // },
              });
              // wasmInstance.exports._start();
          }));
          const setupInterface = () => __awaiter(this, void 0, void 0, function* () {
              if (!wasmInstance) {
                  yield loadWASMPromise;
              }
              const arrayOffset = wasmInstance.exports.Hash_GetBuffer();
              const memoryBuffer = wasmInstance.exports.memory.buffer;
              memoryView = new Uint8Array(memoryBuffer, arrayOffset, MAX_HEAP);
          });
          const init = (bits = null) => {
              initialized = true;
              wasmInstance.exports.Hash_Init(bits);
          };
          const updateUInt8Array = (data) => {
              let read = 0;
              while (read < data.length) {
                  const chunk = data.subarray(read, read + MAX_HEAP);
                  read += chunk.length;
                  memoryView.set(chunk);
                  wasmInstance.exports.Hash_Update(chunk.length);
              }
          };
          const update = (data) => {
              if (!initialized) {
                  throw new Error("update() called before init()");
              }
              const Uint8Buffer = getUInt8Buffer(data);
              updateUInt8Array(Uint8Buffer);
          };
          const digestChars = new Uint8Array(hashLength * 2);
          const digest = (outputType, padding = null) => {
              if (!initialized) {
                  throw new Error("digest() called before init()");
              }
              initialized = false;
              wasmInstance.exports.Hash_Final(padding);
              if (outputType === "binary") {
                  // the data is copied to allow GC of the original memory object
                  return memoryView.slice(0, hashLength);
              }
              return getDigestHex(digestChars, memoryView, hashLength);
          };
          const save = () => {
              if (!initialized) {
                  throw new Error("save() can only be called after init() and before digest()");
              }
              const stateOffset = wasmInstance.exports.Hash_GetState();
              const stateLength = getStateSize();
              const memoryBuffer = wasmInstance.exports.memory.buffer;
              const internalState = new Uint8Array(memoryBuffer, stateOffset, stateLength);
              // prefix is 4 bytes from SHA1 hash of the WASM binary
              // it is used to detect incompatible internal states between different versions of hash-wasm
              const prefixedState = new Uint8Array(WASM_FUNC_HASH_LENGTH + stateLength);
              writeHexToUInt8(prefixedState, binary.hash);
              prefixedState.set(internalState, WASM_FUNC_HASH_LENGTH);
              return prefixedState;
          };
          const load = (state) => {
              if (!(state instanceof Uint8Array)) {
                  throw new Error("load() expects an Uint8Array generated by save()");
              }
              const stateOffset = wasmInstance.exports.Hash_GetState();
              const stateLength = getStateSize();
              const overallLength = WASM_FUNC_HASH_LENGTH + stateLength;
              const memoryBuffer = wasmInstance.exports.memory.buffer;
              if (state.length !== overallLength) {
                  throw new Error(`Bad state length (expected ${overallLength} bytes, got ${state.length})`);
              }
              if (!hexStringEqualsUInt8(binary.hash, state.subarray(0, WASM_FUNC_HASH_LENGTH))) {
                  throw new Error("This state was written by an incompatible hash implementation");
              }
              const internalState = state.subarray(WASM_FUNC_HASH_LENGTH);
              new Uint8Array(memoryBuffer, stateOffset, stateLength).set(internalState);
              initialized = true;
          };
          const isDataShort = (data) => {
              if (typeof data === "string") {
                  // worst case is 4 bytes / char
                  return data.length < MAX_HEAP / 4;
              }
              return data.byteLength < MAX_HEAP;
          };
          let canSimplify = isDataShort;
          switch (binary.name) {
              case "argon2":
              case "scrypt":
                  canSimplify = () => true;
                  break;
              case "blake2b":
              case "blake2s":
                  // if there is a key at blake2 then cannot simplify
                  canSimplify = (data, initParam) => initParam <= 512 && isDataShort(data);
                  break;
              case "blake3":
                  // if there is a key at blake3 then cannot simplify
                  canSimplify = (data, initParam) => initParam === 0 && isDataShort(data);
                  break;
              case "xxhash64": // cannot simplify
              case "xxhash3":
              case "xxhash128":
              case "crc64":
                  canSimplify = () => false;
                  break;
          }
          // shorthand for (init + update + digest) for better performance
          const calculate = (data, initParam = null, digestParam = null) => {
              if (!canSimplify(data, initParam)) {
                  init(initParam);
                  update(data);
                  return digest("hex", digestParam);
              }
              const buffer = getUInt8Buffer(data);
              memoryView.set(buffer);
              wasmInstance.exports.Hash_Calculate(buffer.length, initParam, digestParam);
              return getDigestHex(digestChars, memoryView, hashLength);
          };
          yield setupInterface();
          return {
              getMemory,
              writeMemory,
              getExports,
              setMemorySize,
              init,
              update,
              digest,
              save,
              load,
              calculate,
              hashLength,
          };
      });
  }

  function lockedCreate(mutex, binary, hashLength) {
      return __awaiter(this, void 0, void 0, function* () {
          const unlock = yield mutex.lock();
          const wasm = yield WASMInterface(binary, hashLength);
          unlock();
          return wasm;
      });
  }

  const mutex$l = new Mutex();
  let wasmCache$l = null;
  /**
   * Calculates Adler-32 hash. The resulting 32-bit hash is stored in
   * network byte order (big-endian).
   *
   * @param data Input data (string, Buffer or TypedArray)
   * @returns Computed hash as a hexadecimal string
   */
  function adler32(data) {
      if (wasmCache$l === null) {
          return lockedCreate(mutex$l, wasmJson$l, 4).then((wasm) => {
              wasmCache$l = wasm;
              return wasmCache$l.calculate(data);
          });
      }
      try {
          const hash = wasmCache$l.calculate(data);
          return Promise.resolve(hash);
      }
      catch (err) {
          return Promise.reject(err);
      }
  }
  /**
   * Creates a new Adler-32 hash instance
   */
  function createAdler32() {
      return WASMInterface(wasmJson$l, 4).then((wasm) => {
          wasm.init();
          const obj = {
              init: () => {
                  wasm.init();
                  return obj;
              },
              update: (data) => {
                  wasm.update(data);
                  return obj;
              },
              // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
              digest: (outputType) => wasm.digest(outputType),
              save: () => wasm.save(),
              load: (data) => {
                  wasm.load(data);
                  return obj;
              },
              blockSize: 4,
              digestSize: 4,
          };
          return obj;
      });
  }

  var name$k = "argon2";
  var data$k = "AGFzbQEAAAABKQVgAX8Bf2AAAX9gEH9/f39/f39/f39/f39/f38AYAR/f39/AGACf38AAwYFAAECAwQFBgEBAoCAAgYIAX8BQZCoBAsHQQQGbWVtb3J5AgASSGFzaF9TZXRNZW1vcnlTaXplAAAOSGFzaF9HZXRCdWZmZXIAAQ5IYXNoX0NhbGN1bGF0ZQAECvEyBVgBAn9BACEBAkAgAEEAKAKICCICRg0AAkAgACACayIAQRB2IABBgIB8cSAASWoiAEAAQX9HDQBB/wHADwtBACEBQQBBACkDiAggAEEQdK18NwOICAsgAcALcAECfwJAQQAoAoAIIgANAEEAPwBBEHQiADYCgAhBACgCiAgiAUGAgCBGDQACQEGAgCAgAWsiAEEQdiAAQYCAfHEgAElqIgBAAEF/Rw0AQQAPC0EAQQApA4gIIABBEHStfDcDiAhBACgCgAghAAsgAAvcDgECfiAAIAQpAwAiECAAKQMAIhF8IBFCAYZC/v///x+DIBBC/////w+DfnwiEDcDACAMIBAgDCkDAIVCIIkiEDcDACAIIBAgCCkDACIRfCARQgGGQv7///8fgyAQQv////8Pg358IhA3AwAgBCAQIAQpAwCFQiiJIhA3AwAgACAQIAApAwAiEXwgEEL/////D4MgEUIBhkL+////H4N+fCIQNwMAIAwgECAMKQMAhUIwiSIQNwMAIAggECAIKQMAIhF8IBBC/////w+DIBFCAYZC/v///x+DfnwiEDcDACAEIBAgBCkDAIVCAYk3AwAgASAFKQMAIhAgASkDACIRfCARQgGGQv7///8fgyAQQv////8Pg358IhA3AwAgDSAQIA0pAwCFQiCJIhA3AwAgCSAQIAkpAwAiEXwgEUIBhkL+////H4MgEEL/////D4N+fCIQNwMAIAUgECAFKQMAhUIoiSIQNwMAIAEgECABKQMAIhF8IBBC/////w+DIBFCAYZC/v///x+DfnwiEDcDACANIBAgDSkDAIVCMIkiEDcDACAJIBAgCSkDACIRfCAQQv////8PgyARQgGGQv7///8fg358IhA3AwAgBSAQIAUpAwCFQgGJNwMAIAIgBikDACIQIAIpAwAiEXwgEUIBhkL+////H4MgEEL/////D4N+fCIQNwMAIA4gECAOKQMAhUIgiSIQNwMAIAogECAKKQMAIhF8IBFCAYZC/v///x+DIBBC/////w+DfnwiEDcDACAGIBAgBikDAIVCKIkiEDcDACACIBAgAikDACIRfCAQQv////8PgyARQgGGQv7///8fg358IhA3AwAgDiAQIA4pAwCFQjCJIhA3AwAgCiAQIAopAwAiEXwgEEL/////D4MgEUIBhkL+////H4N+fCIQNwMAIAYgECAGKQMAhUIBiTcDACADIAcpAwAiECADKQMAIhF8IBFCAYZC/v///x+DIBBC/////w+DfnwiEDcDACAPIBAgDykDAIVCIIkiEDcDACALIBAgCykDACIRfCARQgGGQv7///8fgyAQQv////8Pg358IhA3AwAgByAQIAcpAwCFQiiJIhA3AwAgAyAQIAMpAwAiEXwgEEL/////D4MgEUIBhkL+////H4N+fCIQNwMAIA8gECAPKQMAhUIwiSIQNwMAIAsgECALKQMAIhF8IBBC/////w+DIBFCAYZC/v///x+DfnwiEDcDACAHIBAgBykDAIVCAYk3AwAgACAFKQMAIhAgACkDACIRfCARQgGGQv7///8fgyAQQv////8Pg358IhA3AwAgDyAQIA8pAwCFQiCJIhA3AwAgCiAQIAopAwAiEXwgEUIBhkL+////H4MgEEL/////D4N+fCIQNwMAIAUgECAFKQMAhUIoiSIQNwMAIAAgECAAKQMAIhF8IBBC/////w+DIBFCAYZC/v///x+DfnwiEDcDACAPIBAgDykDAIVCMIkiEDcDACAKIBAgCikDACIRfCAQQv////8PgyARQgGGQv7///8fg358IhA3AwAgBSAQIAUpAwCFQgGJNwMAIAEgBikDACIQIAEpAwAiEXwgEUIBhkL+////H4MgEEL/////D4N+fCIQNwMAIAwgECAMKQMAhUIgiSIQNwMAIAsgECALKQMAIhF8IBFCAYZC/v///x+DIBBC/////w+DfnwiEDcDACAGIBAgBikDAIVCKIkiEDcDACABIBAgASkDACIRfCAQQv////8PgyARQgGGQv7///8fg358IhA3AwAgDCAQIAwpAwCFQjCJIhA3AwAgCyAQIAspAwAiEXwgEEL/////D4MgEUIBhkL+////H4N+fCIQNwMAIAYgECAGKQMAhUIBiTcDACACIAcpAwAiECACKQMAIhF8IBFCAYZC/v///x+DIBBC/////w+DfnwiEDcDACANIBAgDSkDAIVCIIkiEDcDACAIIBAgCCkDACIRfCARQgGGQv7///8fgyAQQv////8Pg358IhA3AwAgByAQIAcpAwCFQiiJIhA3AwAgAiAQIAIpAwAiEXwgEEL/////D4MgEUIBhkL+////H4N+fCIQNwMAIA0gECANKQMAhUIwiSIQNwMAIAggECAIKQMAIhF8IBBC/////w+DIBFCAYZC/v///x+DfnwiEDcDACAHIBAgBykDAIVCAYk3AwAgAyAEKQMAIhAgAykDACIRfCARQgGGQv7///8fgyAQQv////8Pg358IhA3AwAgDiAQIA4pAwCFQiCJIhA3AwAgCSAQIAkpAwAiEXwgEUIBhkL+////H4MgEEL/////D4N+fCIQNwMAIAQgECAEKQMAhUIoiSIQNwMAIAMgECADKQMAIhF8IBBC/////w+DIBFCAYZC/v///x+DfnwiEDcDACAOIBAgDikDAIVCMIkiEDcDACAJIBAgCSkDACIRfCAQQv////8PgyARQgGGQv7///8fg358IhA3AwAgBCAQIAQpAwCFQgGJNwMAC98aAQN/QQAhBEEAIAIpAwAgASkDAIU3A5AIQQAgAikDCCABKQMIhTcDmAhBACACKQMQIAEpAxCFNwOgCEEAIAIpAxggASkDGIU3A6gIQQAgAikDICABKQMghTcDsAhBACACKQMoIAEpAyiFNwO4CEEAIAIpAzAgASkDMIU3A8AIQQAgAikDOCABKQM4hTcDyAhBACACKQNAIAEpA0CFNwPQCEEAIAIpA0ggASkDSIU3A9gIQQAgAikDUCABKQNQhTcD4AhBACACKQNYIAEpA1iFNwPoCEEAIAIpA2AgASkDYIU3A/AIQQAgAikDaCABKQNohTcD+AhBACACKQNwIAEpA3CFNwOACUEAIAIpA3ggASkDeIU3A4gJQQAgAikDgAEgASkDgAGFNwOQCUEAIAIpA4gBIAEpA4gBhTcDmAlBACACKQOQASABKQOQAYU3A6AJQQAgAikDmAEgASkDmAGFNwOoCUEAIAIpA6ABIAEpA6ABhTcDsAlBACACKQOoASABKQOoAYU3A7gJQQAgAikDsAEgASkDsAGFNwPACUEAIAIpA7gBIAEpA7gBhTcDyAlBACACKQPAASABKQPAAYU3A9AJQQAgAikDyAEgASkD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";
  var hash$k = "e4cdc523";
  var wasmJson$k = {
  	name: name$k,
  	data: data$k,
  	hash: hash$k
  };

  var name$j = "blake2b";
  var data$j = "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";
  var hash$j = "c6f286e6";
  var wasmJson$j = {
  	name: name$j,
  	data: data$j,
  	hash: hash$j
  };

  const mutex$k = new Mutex();
  let wasmCache$k = null;
  function validateBits$4(bits) {
      if (!Number.isInteger(bits) || bits < 8 || bits > 512 || bits % 8 !== 0) {
          return new Error("Invalid variant! Valid values: 8, 16, ..., 512");
      }
      return null;
  }
  function getInitParam$1(outputBits, keyBits) {
      return outputBits | (keyBits << 16);
  }
  /**
   * Calculates BLAKE2b hash
   * @param data Input data (string, Buffer or TypedArray)
   * @param bits Number of output bits, which has to be a number
   *             divisible by 8, between 8 and 512. Defaults to 512.
   * @param key Optional key (string, Buffer or TypedArray). Maximum length is 64 bytes.
   * @returns Computed hash as a hexadecimal string
   */
  function blake2b(data, bits = 512, key = null) {
      if (validateBits$4(bits)) {
          return Promise.reject(validateBits$4(bits));
      }
      let keyBuffer = null;
      let initParam = bits;
      if (key !== null) {
          keyBuffer = getUInt8Buffer(key);
          if (keyBuffer.length > 64) {
              return Promise.reject(new Error("Max key length is 64 bytes"));
          }
          initParam = getInitParam$1(bits, keyBuffer.length);
      }
      const hashLength = bits / 8;
      if (wasmCache$k === null || wasmCache$k.hashLength !== hashLength) {
          return lockedCreate(mutex$k, wasmJson$j, hashLength).then((wasm) => {
              wasmCache$k = wasm;
              if (initParam > 512) {
                  wasmCache$k.writeMemory(keyBuffer);
              }
              return wasmCache$k.calculate(data, initParam);
          });
      }
      try {
          if (initParam > 512) {
              wasmCache$k.writeMemory(keyBuffer);
          }
          const hash = wasmCache$k.calculate(data, initParam);
          return Promise.resolve(hash);
      }
      catch (err) {
          return Promise.reject(err);
      }
  }
  /**
   * Creates a new BLAKE2b hash instance
   * @param bits Number of output bits, which has to be a number
   *             divisible by 8, between 8 and 512. Defaults to 512.
   * @param key Optional key (string, Buffer or TypedArray). Maximum length is 64 bytes.
   */
  function createBLAKE2b(bits = 512, key = null) {
      if (validateBits$4(bits)) {
          return Promise.reject(validateBits$4(bits));
      }
      let keyBuffer = null;
      let initParam = bits;
      if (key !== null) {
          keyBuffer = getUInt8Buffer(key);
          if (keyBuffer.length > 64) {
              return Promise.reject(new Error("Max key length is 64 bytes"));
          }
          initParam = getInitParam$1(bits, keyBuffer.length);
      }
      const outputSize = bits / 8;
      return WASMInterface(wasmJson$j, outputSize).then((wasm) => {
          if (initParam > 512) {
              wasm.writeMemory(keyBuffer);
          }
          wasm.init(initParam);
          const obj = {
              init: initParam > 512
                  ? () => {
                      wasm.writeMemory(keyBuffer);
                      wasm.init(initParam);
                      return obj;
                  }
                  : () => {
                      wasm.init(initParam);
                      return obj;
                  },
              update: (data) => {
                  wasm.update(data);
                  return obj;
              },
              // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
              digest: (outputType) => wasm.digest(outputType),
              save: () => wasm.save(),
              load: (data) => {
                  wasm.load(data);
                  return obj;
              },
              blockSize: 128,
              digestSize: outputSize,
          };
          return obj;
      });
  }

  function encodeResult(salt, options, res) {
      const parameters = [
          `m=${options.memorySize}`,
          `t=${options.iterations}`,
          `p=${options.parallelism}`,
      ].join(",");
      return `$argon2${options.hashType}$v=19$${parameters}$${encodeBase64(salt, false)}$${encodeBase64(res, false)}`;
  }
  const uint32View = new DataView(new ArrayBuffer(4));
  function int32LE(x) {
      uint32View.setInt32(0, x, true);
      return new Uint8Array(uint32View.buffer);
  }
  function hashFunc(blake512, buf, len) {
      return __awaiter(this, void 0, void 0, function* () {
          if (len <= 64) {
              const blake = yield createBLAKE2b(len * 8);
              blake.update(int32LE(len));
              blake.update(buf);
              return blake.digest("binary");
          }
          const r = Math.ceil(len / 32) - 2;
          const ret = new Uint8Array(len);
          blake512.init();
          blake512.update(int32LE(len));
          blake512.update(buf);
          let vp = blake512.digest("binary");
          ret.set(vp.subarray(0, 32), 0);
          for (let i = 1; i < r; i++) {
              blake512.init();
              blake512.update(vp);
              vp = blake512.digest("binary");
              ret.set(vp.subarray(0, 32), i * 32);
          }
          const partialBytesNeeded = len - 32 * r;
          let blakeSmall;
          if (partialBytesNeeded === 64) {
              blakeSmall = blake512;
              blakeSmall.init();
          }
          else {
              blakeSmall = yield createBLAKE2b(partialBytesNeeded * 8);
          }
          blakeSmall.update(vp);
          vp = blakeSmall.digest("binary");
          ret.set(vp.subarray(0, partialBytesNeeded), r * 32);
          return ret;
      });
  }
  function getHashType(type) {
      switch (type) {
          case "d":
              return 0;
          case "i":
              return 1;
          default:
              return 2;
      }
  }
  function argon2Internal(options) {
      return __awaiter(this, void 0, void 0, function* () {
          var _a;
          const { parallelism, iterations, hashLength } = options;
          const password = getUInt8Buffer(options.password);
          const salt = getUInt8Buffer(options.salt);
          const version = 0x13;
          const hashType = getHashType(options.hashType);
          const { memorySize } = options; // in KB
          const secret = getUInt8Buffer((_a = options.secret) !== null && _a !== void 0 ? _a : "");
          const [argon2Interface, blake512] = yield Promise.all([
              WASMInterface(wasmJson$k, 1024),
              createBLAKE2b(512),
          ]);
          // last block is for storing the init vector
          argon2Interface.setMemorySize(memorySize * 1024 + 1024);
          const initVector = new Uint8Array(24);
          const initVectorView = new DataView(initVector.buffer);
          initVectorView.setInt32(0, parallelism, true);
          initVectorView.setInt32(4, hashLength, true);
          initVectorView.setInt32(8, memorySize, true);
          initVectorView.setInt32(12, iterations, true);
          initVectorView.setInt32(16, version, true);
          initVectorView.setInt32(20, hashType, true);
          argon2Interface.writeMemory(initVector, memorySize * 1024);
          blake512.init();
          blake512.update(initVector);
          blake512.update(int32LE(password.length));
          blake512.update(password);
          blake512.update(int32LE(salt.length));
          blake512.update(salt);
          blake512.update(int32LE(secret.length));
          blake512.update(secret);
          blake512.update(int32LE(0)); // associatedData length + associatedData
          const segments = Math.floor(memorySize / (parallelism * 4)); // length of each lane
          const lanes = segments * 4;
          const param = new Uint8Array(72);
          const H0 = blake512.digest("binary");
          param.set(H0);
          for (let lane = 0; lane < parallelism; lane++) {
              param.set(int32LE(0), 64);
              param.set(int32LE(lane), 68);
              let position = lane * lanes;
              let chunk = yield hashFunc(blake512, param, 1024);
              argon2Interface.writeMemory(chunk, position * 1024);
              position += 1;
              param.set(int32LE(1), 64);
              chunk = yield hashFunc(blake512, param, 1024);
              argon2Interface.writeMemory(chunk, position * 1024);
          }
          const C = new Uint8Array(1024);
          writeHexToUInt8(C, argon2Interface.calculate(new Uint8Array([]), memorySize));
          const res = yield hashFunc(blake512, C, hashLength);
          if (options.outputType === "hex") {
              const digestChars = new Uint8Array(hashLength * 2);
              return getDigestHex(digestChars, res, hashLength);
          }
          if (options.outputType === "encoded") {
              return encodeResult(salt, options, res);
          }
          // return binary format
          return res;
      });
  }
  const validateOptions$3 = (options) => {
      var _a;
      if (!options || typeof options !== "object") {
          throw new Error("Invalid options parameter. It requires an object.");
      }
      if (!options.password) {
          throw new Error("Password must be specified");
      }
      options.password = getUInt8Buffer(options.password);
      if (options.password.length < 1) {
          throw new Error("Password must be specified");
      }
      if (!options.salt) {
          throw new Error("Salt must be specified");
      }
      options.salt = getUInt8Buffer(options.salt);
      if (options.salt.length < 8) {
          throw new Error("Salt should be at least 8 bytes long");
      }
      options.secret = getUInt8Buffer((_a = options.secret) !== null && _a !== void 0 ? _a : "");
      if (!Number.isInteger(options.iterations) || options.iterations < 1) {
          throw new Error("Iterations should be a positive number");
      }
      if (!Number.isInteger(options.parallelism) || options.parallelism < 1) {
          throw new Error("Parallelism should be a positive number");
      }
      if (!Number.isInteger(options.hashLength) || options.hashLength < 4) {
          throw new Error("Hash length should be at least 4 bytes.");
      }
      if (!Number.isInteger(options.memorySize)) {
          throw new Error("Memory size should be specified.");
      }
      if (options.memorySize < 8 * options.parallelism) {
          throw new Error("Memory size should be at least 8 * parallelism.");
      }
      if (options.outputType === undefined) {
          options.outputType = "hex";
      }
      if (!["hex", "binary", "encoded"].includes(options.outputType)) {
          throw new Error(`Insupported output type ${options.outputType}. Valid values: ['hex', 'binary', 'encoded']`);
      }
  };
  /**
   * Calculates hash using the argon2i password-hashing function
   * @returns Computed hash
   */
  function argon2i(options) {
      return __awaiter(this, void 0, void 0, function* () {
          validateOptions$3(options);
          return argon2Internal(Object.assign(Object.assign({}, options), { hashType: "i" }));
      });
  }
  /**
   * Calculates hash using the argon2id password-hashing function
   * @returns Computed hash
   */
  function argon2id(options) {
      return __awaiter(this, void 0, void 0, function* () {
          validateOptions$3(options);
          return argon2Internal(Object.assign(Object.assign({}, options), { hashType: "id" }));
      });
  }
  /**
   * Calculates hash using the argon2d password-hashing function
   * @returns Computed hash
   */
  function argon2d(options) {
      return __awaiter(this, void 0, void 0, function* () {
          validateOptions$3(options);
          return argon2Internal(Object.assign(Object.assign({}, options), { hashType: "d" }));
      });
  }
  const getHashParameters = (password, encoded, secret) => {
      const regex = /^\$argon2(id|i|d)\$v=([0-9]+)\$((?:[mtp]=[0-9]+,){2}[mtp]=[0-9]+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;
      const match = encoded.match(regex);
      if (!match) {
          throw new Error("Invalid hash");
      }
      const [, hashType, version, parameters, salt, hash] = match;
      if (version !== "19") {
          throw new Error(`Unsupported version: ${version}`);
      }
      const parsedParameters = {};
      const paramMap = { m: "memorySize", p: "parallelism", t: "iterations" };
      for (const x of parameters.split(",")) {
          const [n, v] = x.split("=");
          parsedParameters[paramMap[n]] = Number(v);
      }
      return Object.assign(Object.assign({}, parsedParameters), { password,
          secret, hashType: hashType, salt: decodeBase64(salt), hashLength: getDecodeBase64Length(hash), outputType: "encoded" });
  };
  const validateVerifyOptions$1 = (options) => {
      if (!options || typeof options !== "object") {
          throw new Error("Invalid options parameter. It requires an object.");
      }
      if (options.hash === undefined || typeof options.hash !== "string") {
          throw new Error("Hash should be specified");
      }
  };
  /**
   * Verifies password using the argon2 password-hashing function
   * @returns True if the encoded hash matches the password
   */
  function argon2Verify(options) {
      return __awaiter(this, void 0, void 0, function* () {
          validateVerifyOptions$1(options);
          const params = getHashParameters(options.password, options.hash, options.secret);
          validateOptions$3(params);
          const hashStart = options.hash.lastIndexOf("$") + 1;
          const result = (yield argon2Internal(params));
          return result.substring(hashStart) === options.hash.substring(hashStart);
      });
  }

  var name$i = "blake2s";
  var data$i = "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";
  var hash$i = "5c0ff166";
  var wasmJson$i = {
  	name: name$i,
  	data: data$i,
  	hash: hash$i
  };

  const mutex$j = new Mutex();
  let wasmCache$j = null;
  function validateBits$3(bits) {
      if (!Number.isInteger(bits) || bits < 8 || bits > 256 || bits % 8 !== 0) {
          return new Error("Invalid variant! Valid values: 8, 16, ..., 256");
      }
      return null;
  }
  function getInitParam(outputBits, keyBits) {
      return outputBits | (keyBits << 16);
  }
  /**
   * Calculates BLAKE2s hash
   * @param data Input data (string, Buffer or TypedArray)
   * @param bits Number of output bits, which has to be a number
   *             divisible by 8, between 8 and 256. Defaults to 256.
   * @param key Optional key (string, Buffer or TypedArray). Maximum length is 32 bytes.
   * @returns Computed hash as a hexadecimal string
   */
  function blake2s(data, bits = 256, key = null) {
      if (validateBits$3(bits)) {
          return Promise.reject(validateBits$3(bits));
      }
      let keyBuffer = null;
      let initParam = bits;
      if (key !== null) {
          keyBuffer = getUInt8Buffer(key);
          if (keyBuffer.length > 32) {
              return Promise.reject(new Error("Max key length is 32 bytes"));
          }
          initParam = getInitParam(bits, keyBuffer.length);
      }
      const hashLength = bits / 8;
      if (wasmCache$j === null || wasmCache$j.hashLength !== hashLength) {
          return lockedCreate(mutex$j, wasmJson$i, hashLength).then((wasm) => {
              wasmCache$j = wasm;
              if (initParam > 512) {
                  wasmCache$j.writeMemory(keyBuffer);
              }
              return wasmCache$j.calculate(data, initParam);
          });
      }
      try {
          if (initParam > 512) {
              wasmCache$j.writeMemory(keyBuffer);
          }
          const hash = wasmCache$j.calculate(data, initParam);
          return Promise.resolve(hash);
      }
      catch (err) {
          return Promise.reject(err);
      }
  }
  /**
   * Creates a new BLAKE2s hash instance
   * @param bits Number of output bits, which has to be a number
   *             divisible by 8, between 8 and 256. Defaults to 256.
   * @param key Optional key (string, Buffer or TypedArray). Maximum length is 32 bytes.
   */
  function createBLAKE2s(bits = 256, key = null) {
      if (validateBits$3(bits)) {
          return Promise.reject(validateBits$3(bits));
      }
      let keyBuffer = null;
      let initParam = bits;
      if (key !== null) {
          keyBuffer = getUInt8Buffer(key);
          if (keyBuffer.length > 32) {
              return Promise.reject(new Error("Max key length is 32 bytes"));
          }
          initParam = getInitParam(bits, keyBuffer.length);
      }
      const outputSize = bits / 8;
      return WASMInterface(wasmJson$i, outputSize).then((wasm) => {
          if (initParam > 512) {
              wasm.writeMemory(keyBuffer);
          }
          wasm.init(initParam);
          const obj = {
              init: initParam > 512
                  ? () => {
                      wasm.writeMemory(keyBuffer);
                      wasm.init(initParam);
                      return obj;
                  }
                  : () => {
                      wasm.init(initParam);
                      return obj;
                  },
              update: (data) => {
                  wasm.update(data);
                  return obj;
              },
              // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
              digest: (outputType) => wasm.digest(outputType),
              save: () => wasm.save(),
              load: (data) => {
                  wasm.load(data);
                  return obj;
              },
              blockSize: 64,
              digestSize: outputSize,
          };
          return obj;
      });
  }

  var name$h = "blake3";
  var data$h = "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IQEgAkFAaiICQcAASw0ACwsCQEHAACAHQf8BcSIGayIFIAIgBSACSRsiCUUNACAJQQNxIQtBACEFAkAgCUEESQ0AIAAgBmohByAJQfwAcSEIQQAhBQNAIAcgBWoiAkEoaiABIAVqIgotAAA6AAAgAkEpaiAKQQFqLQAAOgAAIAJBKmogCkECai0AADoAACACQStqIApBA2otAAA6AAAgCCAFQQRqIgVHDQALCwJAIAtFDQAgASAFaiEBIAUgBmogAGpBKGohBQNAIAUgAS0AADoAACABQQFqIQEgBUEBaiEFIAtBf2oiCw0ACwsgAC0AaCEHCyAAIAcgCWo6AGggA0HAAGokAAveAwQFfwN+BX8GfiMAQdABayIBJAACQCAAe6ciAkEALQCQigEiA08NAEEALQCKigFBBHIhBCABQShqIQVBACkDmIkBIQBBACkDkIkBIQZBACkDiIkBIQdBACkDgIkBIQggAyEJA0AgASAANwMYIAEgBjcDECABIAc3AwggASAINwMAIAEgA0EFdCIDQdGJAWoiCikDADcDKCABIANB2YkBaiILKQMANwMwIAEgA0HhiQFqIgwpAwA3AzggASADQemJAWoiDSkDADcDQCABIANB8YkBaikDADcDSCABIANB+YkBaikDADcDUCABIANBgYoBaikDADcDWCADQYmKAWopAwAhDiABQcAAOgBoIAEgDjcDYCABQgA3AyAgASAEOgBpIAEgADcDiAEgASAGNwOAASABIAc3A3ggASAINwNwIAFBkAFqIAFB8ABqIAVBwABCACAEQf8BcRACIAEpA7ABIQ4gASkDkAEhDyABKQO4ASEQIAEpA5gBIREgASkDwAEhEiABKQOgASETIA0gASkDyAEgASkDqAGFNwMAIAwgEiAThTcDACALIBAgEYU3AwAgCiAOIA+FNwMAIAlBf2oiCUH/AXEiAyACSw0AC0EAIAk6AJCKAQsgAUHQAWokAAvHCQIKfwV+IwBB4AJrIgUkAAJAAkAgAUGACEsNACAFIAA2AvwBIAVB/AFqIAFBgAhGIgZBECACQQEgA0EBQQIgBBABIAZBCnQiByABTw0BIAVB4ABqIgZCADcDACAFQdgAaiIIQgA3AwAgBUHQAGoiCUIANwMAIAVByABqIgpCADcDACAFQcAAaiILQgA3AwAgBUE4aiIMQgA3AwAgBUEwaiINQgA3AwAgBSADOgBqIAVCADcDKCAFQQA7AWggBUEAKQOAiQE3AwAgBUEAKQOIiQE3AwggBUEAKQOQiQE3AxAgBUEAKQOYiQE3AxggBSABQYAIRiIOrSACfDcDICAFIAAgB2pBACABIA4bEAQgBUGIAWpBMGogDSkDADcDACAFQYgBakE4aiAMKQMANwMAIAUgBSkDACIPNwOIASAFIAUpAwgiEDcDkAEgBSAFKQMQIhE3A5gBIAUgBSkDGCISNwOgASAFIAUpAyg3A7ABIAUtAGohACAFLQBpIQcgBSkDICECIAUtAGghASAFQYgBakHAAGogCykDADcDACAFQYgBakHIAGogCikDADcDACAFQYgBakHQAGogCSkDADcDACAFQYgBakHYAGogCCkDADcDACAFQYgBakHgAGogBikDADcDACAFIAE6APABIAUgAjcDqAEgBSAAIAdFckECciIAOgDxASAFIBI3A5gCIAUgETcDkAIgBSAQNwOIAiAFIA83A4ACIAVBoAJqIAVBgAJqIAVBsAFqIAEgAiAAQf8BcRACIAUpA8ACIQIgBSkDoAIhDyAFKQPIAiEQIAUpA6gCIREgBSkD0AIhEiAFKQOwAiETIAQgDkEFdGoiASAFKQPYAiAFKQO4AoU3AxggASASIBOFNwMQIAEgECARhTcDCCABIAIgD4U3AwBBAkEBIA4bIQYMAQsgAEIBIAFBf2pBCnZBAXKteUI/hYYiD6dBCnQiDiACIAMgBRAGIQcgACAOaiABIA5rIA9C////AYMgAnwgAyAFQcAAQSAgDkGACEsbahAGIQECQCAHQQFHDQAgBCAFKQMANwMAIAQgBSkDCDcDCCAEIAUpAxA3AxAgBCAFKQMYNwMYIAQgBSkDIDcDICAEIAUpAyg3AyggBCAFKQMwNwMwIAQgBSkDODcDOEECIQYMAQtBACEGQQAhAAJAIAEgB2oiCUECSQ0AIAlBfmoiCkEBdkEBaiIGQQNxIQ5BACEHAkAgCkEGSQ0AIAZB/P///wdxIQhBACEHIAVBiAFqIQEgBSEAA0AgASAANgIAIAFBDGogAEHAAWo2AgAgAUEIaiAAQYABajYCACABQQRqIABBwABqNgIAIABBgAJqIQAgAUEQaiEBIAggB0EEaiIHRw0ACwsgCkF+cSEIAkAgDkUNACAFIAdBBnRqIQEgBUGIAWogB0ECdGohAANAIAAgATYCACABQcAAaiEBIABBBGohACAOQX9qIg4NAAsLIAhBAmohAAsgBUGIAWogBkEBQgBBACADQQRyQQBBACAEEAEgACAJTw0AIAQgBkEFdGoiASAFIAZBBnRqIgApAwA3AwAgASAAKQMINwMIIAEgACkDEDcDECABIAApAxg3AxggBkEBaiEGCyAFQeACaiQAIAYLrRAIAn8EfgF/AX4EfwR+BH8EfiMAQfABayIBJAACQCAARQ0AAkBBAC0AkIoBIgINACABQTBqQQApA9CJATcDACABQThqQQApA9iJATcDACABQQApA6CJASIDNwMAIAFBACkDqIkBIgQ3AwggAUEAKQOwiQEiBTcDECABQQApA7iJASIGNwMYIAFBACkDyIkBNwMoQQAtAIqKASECQQAtAImKASEHQQApA8CJASEIQQAtAIiKASEJIAFBwABqQQApA+CJATcDACABQcgAakEAKQPoiQE3AwAgAUHQAGpBACkD8IkBNwMAIAFB2ABqQQApA/iJATcDACABQeAAakEAKQOAigE3AwAgASAJOgBoIAEgCDcDICABIAIgB0VyIgJBAnI6AGkgAUEoaiEKQgAhCEGACSELIAJBCnJB/wFxIQwDQCABQbABaiABIAogCUH/AXEgCCAMEAIgASABKQPQASINIAEpA7ABhTcDcCABIAEpA9gBIg4gASkDuAGFNwN4IAEgASkD4AEiDyABKQPAAYU3A4ABIAEgASkD6AEiECAGhTcDqAEgASAPIAWFNwOgASABIA4gBIU3A5gBIAEgDSADhTcDkAEgASAQIAEpA8gBhTcDiAEgAEHAACAAQcAASRsiEUF/aiESAkACQCARQQdxIhMNACABQfAAaiECIAshByARIRQMAQsgEUH4AHEhFCABQfAAaiECIAshBwNAIAcgAi0AADoAACAHQQFqIQcgAkEBaiECIBNBf2oiEw0ACwsCQCASQQdJDQADQCAHIAIpAAA3AAAgB0EIaiEHIAJBCGohAiAUQXhqIhQNAAsLIAhCAXwhCCALIBFqIQsgACARayIADQAMAgsLAkACQAJAQQAtAImKASIHQQZ0QQBBAC0AiIoBIhFrRg0AIAEgEToAaCABQQApA4CKATcDYCABQQApA/iJATcDWCABQQApA/CJATcDUCABQQApA+iJATcDSCABQQApA+CJATcDQCABQQApA9iJATcDOCABQQApA9CJATcDMCABQQApA8iJATcDKCABQQApA8CJASIINwMgIAFBACkDuIkBIgM3AxggAUEAKQOwiQEiBDcDECABQQApA6iJASIFNwMIIAFBACkDoIkBIgY3AwAgAUEALQCKigEiEyAHRXJBAnIiCzoAaSATQQRyIRNBACkDmIkBIQ1BACkDkIkBIQ5BACkDiIkBIQ9BACkDgIkBIRAMAQtBwAAhESABQcAAOgBoQgAhCCABQgA3AyAgAUEAKQOYiQEiDTcDGCABQQApA5CJASIONwMQIAFBACkDiIkBIg83AwggAUEAKQOAiQEiEDcDACABQQAtAIqKAUEEciITOgBpIAEgAkF+aiICQQV0IgdByYoBaikDADcDYCABIAdBwYoBaikDADcDWCABIAdBuYoBaikDADcDUCABIAdBsYoBaikDADcDSCABIAdBqYoBaikDADcDQCABIAdBoYoBaikDADcDOCABIAdBmYoBaikDADcDMCABIAdBkYoBaikDADcDKCATIQsgECEGIA8hBSAOIQQgDSEDIAJFDQELIAJBf2oiB0EFdCIUQZGKAWopAwAhFSAUQZmKAWopAwAhFiAUQaGKAWopAwAhFyAUQamKAWopAwAhGCABIAM3A4gBIAEgBDcDgAEgASAFNwN4IAEgBjcDcCABQbABaiABQfAAaiABQShqIhQgESAIIAtB/wFxEAIgASATOgBpIAFBwAA6AGggASAYNwNAIAEgFzcDOCABIBY3AzAgASAVNwMoIAFCADcDICABIA03AxggASAONwMQIAEgDzcDCCABIBA3AwAgASABKQPoASABKQPIAYU3A2AgASABKQPgASABKQPAAYU3A1ggASABKQPYASABKQO4AYU3A1AgASABKQPQASABKQOwAYU3A0ggB0UNACACQQV0QemJAWohAiATQf8BcSERA0AgAkFoaikDACEIIAJBcGopAwAhAyACQXhqKQMAIQQgAikDACEFIAEgDTcDiAEgASAONwOAASABIA83A3ggASAQNwNwIAFBsAFqIAFB8ABqIBRBwABCACAREAIgASATOgBpIAFBwAA6AGggASAFNwNAIAEgBDcDOCABIAM3AzAgASAINwMoIAFCADcDICABIA03AxggASAONwMQIAEgDzcDCCABIBA3AwAgASABKQPoASABKQPIAYU3A2AgASABKQPgASABKQPAAYU3A1ggASABKQPYASABKQO4AYU3A1AgASABKQPQASABKQOwAYU3A0ggAkFgaiECIAdBf2oiBw0ACwsgAUEoaiEJQgAhCEGACSELIBNBCHJB/wFxIQoDQCABQbABaiABIAlBwAAgCCAKEAIgASABKQPQASIDIAEpA7ABhTcDcCABIAEpA9gBIgQgASkDuAGFNwN4IAEgASkD4AEiBSABKQPAAYU3A4ABIAEgDSABKQPoASIGhTcDqAEgASAOIAWFNwOgASABIA8gBIU3A5gBIAEgECADhTcDkAEgASAGIAEpA8gBhTcDiAEgAEHAACAAQcAASRsiEUF/aiESAkACQCARQQdxIhMNACABQfAAaiECIAshByARIRQMAQsgEUH4AHEhFCABQfAAaiECIAshBwNAIAcgAi0AADoAACAHQQFqIQcgAkEBaiECIBNBf2oiEw0ACwsCQCASQQdJDQADQCAHIAIpAAA3AAAgB0EIaiEHIAJBCGohAiAUQXhqIhQNAAsLIAhCAXwhCCALIBFqIQsgACARayIADQALCyABQfABaiQAC6MCAQR+AkACQCAAQSBGDQBCq7OP/JGjs/DbACEBQv+kuYjFkdqCm38hAkLy5rvjo6f9p6V/IQNC58yn0NbQ67O7fyEEQQAhAAwBC0EAKQOYCSEBQQApA5AJIQJBACkDiAkhA0EAKQOACSEEQRAhAAtBACAAOgCKigFBAEIANwOAigFBAEIANwP4iQFBAEIANwPwiQFBAEIANwPoiQFBAEIANwPgiQFBAEIANwPYiQFBAEIANwPQiQFBAEIANwPIiQFBAEIANwPAiQFBACABNwO4iQFBACACNwOwiQFBACADNwOoiQFBACAENwOgiQFBACABNwOYiQFBACACNwOQiQFBACADNwOIiQFBACAENwOAiQFBAEEAOgCQigFBAEEAOwGIigELBgAgABADCwYAIAAQBwsGAEGAiQELqwIBBH4CQAJAIAFBIEYNAEKrs4/8kaOz8NsAIQNC/6S5iMWR2oKbfyEEQvLmu+Ojp/2npX8hBULnzKfQ1tDrs7t/IQZBACEBDAELQQApA5gJIQNBACkDkAkhBEEAKQOICSEFQQApA4AJIQZBECEBC0EAIAE6AIqKAUEAQgA3A4CKAUEAQgA3A/iJAUEAQgA3A/CJAUEAQgA3A+iJAUEAQgA3A+CJAUEAQgA3A9iJAUEAQgA3A9CJAUEAQgA3A8iJAUEAQgA3A8CJAUEAIAM3A7iJAUEAIAQ3A7CJAUEAIAU3A6iJAUEAIAY3A6CJAUEAIAM3A5iJAUEAIAQ3A5CJAUEAIAU3A4iJAUEAIAY3A4CJAUEAQQA6AJCKAUEAQQA7AYiKASAAEAMgAhAHCwsLAQBBgAgLBHgHAAA=";
  var hash$h = "215d875f";
  var wasmJson$h = {
  	name: name$h,
  	data: data$h,
  	hash: hash$h
  };

  const mutex$i = new Mutex();
  let wasmCache$i = null;
  function validateBits$2(bits) {
      if (!Number.isInteger(bits) || bits < 8 || bits % 8 !== 0) {
          return new Error("Invalid variant! Valid values: 8, 16, ...");
      }
      return null;
  }
  /**
   * Calculates BLAKE3 hash
   * @param data Input data (string, Buffer or TypedArray)
   * @param bits Number of output bits, which has to be a number
   *             divisible by 8. Defaults to 256.
   * @param key Optional key (string, Buffer or TypedArray). Length should be 32 bytes.
   * @returns Computed hash as a hexadecimal string
   */
  function blake3(data, bits = 256, key = null) {
      if (validateBits$2(bits)) {
          return Promise.reject(validateBits$2(bits));
      }
      let keyBuffer = null;
      let initParam = 0; // key is empty by default
      if (key !== null) {
          keyBuffer = getUInt8Buffer(key);
          if (keyBuffer.length !== 32) {
              return Promise.reject(new Error("Key length must be exactly 32 bytes"));
          }
          initParam = 32;
      }
      const hashLength = bits / 8;
      const digestParam = hashLength;
      if (wasmCache$i === null || wasmCache$i.hashLength !== hashLength) {
          return lockedCreate(mutex$i, wasmJson$h, hashLength).then((wasm) => {
              wasmCache$i = wasm;
              if (initParam === 32) {
                  wasmCache$i.writeMemory(keyBuffer);
              }
              return wasmCache$i.calculate(data, initParam, digestParam);
          });
      }
      try {
          if (initParam === 32) {
              wasmCache$i.writeMemory(keyBuffer);
          }
          const hash = wasmCache$i.calculate(data, initParam, digestParam);
          return Promise.resolve(hash);
      }
      catch (err) {
          return Promise.reject(err);
      }
  }
  /**
   * Creates a new BLAKE3 hash instance
   * @param bits Number of output bits, which has to be a number
   *             divisible by 8. Defaults to 256.
   * @param key Optional key (string, Buffer or TypedArray). Length should be 32 bytes.
   */
  function createBLAKE3(bits = 256, key = null) {
      if (validateBits$2(bits)) {
          return Promise.reject(validateBits$2(bits));
      }
      let keyBuffer = null;
      let initParam = 0; // key is empty by default
      if (key !== null) {
          keyBuffer = getUInt8Buffer(key);
          if (keyBuffer.length !== 32) {
              return Promise.reject(new Error("Key length must be exactly 32 bytes"));
          }
          initParam = 32;
      }
      const outputSize = bits / 8;
      const digestParam = outputSize;
      return WASMInterface(wasmJson$h, outputSize).then((wasm) => {
          if (initParam === 32) {
              wasm.writeMemory(keyBuffer);
          }
          wasm.init(initParam);
          const obj = {
              init: initParam === 32
                  ? () => {
                      wasm.writeMemory(keyBuffer);
                      wasm.init(initParam);
                      return obj;
                  }
                  : () => {
                      wasm.init(initParam);
                      return obj;
                  },
              update: (data) => {
                  wasm.update(data);
                  return obj;
              },
              // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
              digest: (outputType) => wasm.digest(outputType, digestParam),
              save: () => wasm.save(),
              load: (data) => {
                  wasm.load(data);
                  return obj;
              },
              blockSize: 64,
              digestSize: outputSize,
          };
          return obj;
      });
  }

  var name$g = "crc32";
  var data$g = "AGFzbQEAAAABEQRgAAF/YAF/AGAAAGACf38AAwgHAAEBAQIAAwUEAQECAgYOAn8BQZDJBQt/AEGACAsHcAgGbWVtb3J5AgAOSGFzaF9HZXRCdWZmZXIAAAlIYXNoX0luaXQAAgtIYXNoX1VwZGF0ZQADCkhhc2hfRmluYWwABA1IYXNoX0dldFN0YXRlAAUOSGFzaF9DYWxjdWxhdGUABgpTVEFURV9TSVpFAwEKkggHBQBBgAkLwwMBA39BgIkBIQFBACECA0AgAUEAQQBBAEEAQQBBAEEAQQAgAkEBcWsgAHEgAkEBdnMiA0EBcWsgAHEgA0EBdnMiA0EBcWsgAHEgA0EBdnMiA0EBcWsgAHEgA0EBdnMiA0EBcWsgAHEgA0EBdnMiA0EBcWsgAHEgA0EBdnMiA0EBcWsgAHEgA0EBdnMiA0EBcWsgAHEgA0EBdnM2AgAgAUEEaiEBIAJBAWoiAkGAAkcNAAtBACEAA0AgAEGEkQFqIABBhIkBaigCACICQf8BcUECdEGAiQFqKAIAIAJBCHZzIgI2AgAgAEGEmQFqIAJB/wFxQQJ0QYCJAWooAgAgAkEIdnMiAjYCACAAQYShAWogAkH/AXFBAnRBgIkBaigCACACQQh2cyICNgIAIABBhKkBaiACQf8BcUECdEGAiQFqKAIAIAJBCHZzIgI2AgAgAEGEsQFqIAJB/wFxQQJ0QYCJAWooAgAgAkEIdnMiAjYCACAAQYS5AWogAkH/AXFBAnRBgIkBaigCACACQQh2cyICNgIAIABBhMEBaiACQf8BcUECdEGAiQFqKAIAIAJBCHZzNgIAIABBBGoiAEH8B0cNAAsLJwACQEEAKAKAyQEgAEYNACAAEAFBACAANgKAyQELQQBBADYChMkBC4gDAQN/QQAoAoTJAUF/cyEBQYAJIQICQCAAQQhJDQBBgAkhAgNAIAJBBGooAgAiA0EOdkH8B3FBgJEBaigCACADQRZ2QfwHcUGAiQFqKAIAcyADQQZ2QfwHcUGAmQFqKAIAcyADQf8BcUECdEGAoQFqKAIAcyACKAIAIAFzIgFBFnZB/AdxQYCpAWooAgBzIAFBDnZB/AdxQYCxAWooAgBzIAFBBnZB/AdxQYC5AWooAgBzIAFB/wFxQQJ0QYDBAWooAgBzIQEgAkEIaiECIABBeGoiAEEHSw0ACwsCQCAARQ0AAkACQCAAQQFxDQAgACEDDAELIAFB/wFxIAItAABzQQJ0QYCJAWooAgAgAUEIdnMhASACQQFqIQIgAEF/aiEDCyAAQQFGDQADQCABQf8BcSACLQAAc0ECdEGAiQFqKAIAIAFBCHZzIgFB/wFxIAJBAWotAABzQQJ0QYCJAWooAgAgAUEIdnMhASACQQJqIQIgA0F+aiIDDQALC0EAIAFBf3M2AoTJAQsyAQF/QQBBACgChMkBIgBBGHQgAEGA/gNxQQh0ciAAQQh2QYD+A3EgAEEYdnJyNgKACQsGAEGEyQELWQACQEEAKAKAyQEgAUYNACABEAFBACABNgKAyQELQQBBADYChMkBIAAQA0EAQQAoAoTJASIBQRh0IAFBgP4DcUEIdHIgAUEIdkGA/gNxIAFBGHZycjYCgAkLCwsBAEGACAsEBAAAAA==";
  var hash$g = "d2eba587";
  var wasmJson$g = {
  	name: name$g,
  	data: data$g,
  	hash: hash$g
  };

  const mutex$h = new Mutex();
  let wasmCache$h = null;
  function validatePoly(poly) {
      if (!Number.isInteger(poly) || poly < 0 || poly > 0xffffffff) {
          return new Error("Polynomial must be a valid 32-bit long unsigned integer");
      }
      return null;
  }
  /**
   * Calculates CRC-32 hash
   * @param data Input data (string, Buffer or TypedArray)
   * @param polynomial Input polynomial (defaults to 0xedb88320, for CRC32C use 0x82f63b78)
   * @returns Computed hash as a hexadecimal string
   */
  function crc32(data, polynomial = 0xedb88320) {
      if (validatePoly(polynomial)) {
          return Promise.reject(validatePoly(polynomial));
      }
      if (wasmCache$h === null) {
          return lockedCreate(mutex$h, wasmJson$g, 4).then((wasm) => {
              wasmCache$h = wasm;
              return wasmCache$h.calculate(data, polynomial);
          });
      }
      try {
          const hash = wasmCache$h.calculate(data, polynomial);
          return Promise.resolve(hash);
      }
      catch (err) {
          return Promise.reject(err);
      }
  }
  /**
   * Creates a new CRC-32 hash instance
   * @param polynomial Input polynomial (defaults to 0xedb88320, for CRC32C use 0x82f63b78)
   */
  function createCRC32(polynomial = 0xedb88320) {
      if (validatePoly(polynomial)) {
          return Promise.reject(validatePoly(polynomial));
      }
      return WASMInterface(wasmJson$g, 4).then((wasm) => {
          wasm.init(polynomial);
          const obj = {
              init: () => {
                  wasm.init(polynomial);
                  return obj;
              },
              update: (data) => {
                  wasm.update(data);
                  return obj;
              },
              // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
              digest: (outputType) => wasm.digest(outputType),
              save: () => wasm.save(),
              load: (data) => {
                  wasm.load(data);
                  return obj;
              },
              blockSize: 4,
              digestSize: 4,
          };
          return obj;
      });
  }

  var name$f = "crc64";
  var data$f = "AGFzbQEAAAABDANgAAF/YAAAYAF/AAMHBgABAgEAAQUEAQECAgYOAn8BQZCJBgt/AEGACAsHcAgGbWVtb3J5AgAOSGFzaF9HZXRCdWZmZXIAAAlIYXNoX0luaXQAAQtIYXNoX1VwZGF0ZQACCkhhc2hfRmluYWwAAw1IYXNoX0dldFN0YXRlAAQOSGFzaF9DYWxjdWxhdGUABQpTVEFURV9TSVpFAwEKgwgGBQBBgAkL9QMDAX4BfwJ+AkBBACkDgIkCQQApA4AJIgBRDQBBgIkBIQFCACECA0AgAUIAQgBCAEIAQgBCAEIAQgAgAkIBg30gAIMgAkIBiIUiA0IBg30gAIMgA0IBiIUiA0IBg30gAIMgA0IBiIUiA0IBg30gAIMgA0IBiIUiA0IBg30gAIMgA0IBiIUiA0IBg30gAIMgA0IBiIUiA0IBg30gAIMgA0IBiIUiA0IBg30gAIMgA0IBiIU3AwAgAUEIaiEBIAJCAXwiAkKAAlINAAtBACEBA0AgAUGImQFqIAFBiIkBaikDACICp0H/AXFBA3RBgIkBaikDACACQgiIhSICNwMAIAFBiKkBaiACp0H/AXFBA3RBgIkBaikDACACQgiIhSICNwMAIAFBiLkBaiACp0H/AXFBA3RBgIkBaikDACACQgiIhSICNwMAIAFBiMkBaiACp0H/AXFBA3RBgIkBaikDACACQgiIhSICNwMAIAFBiNkBaiACp0H/AXFBA3RBgIkBaikDACACQgiIhSICNwMAIAFBiOkBaiACp0H/AXFBA3RBgIkBaikDACACQgiIhSICNwMAIAFBiPkBaiACp0H/AXFBA3RBgIkBaikDACACQgiIhTcDACABQQhqIgFB+A9HDQALQQAgADcDgIkCC0EAQgA3A4iJAguUAwIBfgJ/QQApA4iJAkJ/hSEBQYAJIQICQCAAQQhJDQBBgAkhAgNAIAIpAwAgAYUiAUIwiKdB/wFxQQN0QYCZAWopAwAgAUI4iKdBA3RBgIkBaikDAIUgAUIoiKdB/wFxQQN0QYCpAWopAwCFIAFCIIinQf8BcUEDdEGAuQFqKQMAhSABpyIDQRV2QfgPcUGAyQFqKQMAhSADQQ12QfgPcUGA2QFqKQMAhSADQQV2QfgPcUGA6QFqKQMAhSADQf8BcUEDdEGA+QFqKQMAhSEBIAJBCGohAiAAQXhqIgBBB0sNAAsLAkAgAEUNAAJAAkAgAEEBcQ0AIAAhAwwBCyABQv8BgyACMQAAhadBA3RBgIkBaikDACABQgiIhSEBIAJBAWohAiAAQX9qIQMLIABBAUYNAANAIAFC/wGDIAIxAACFp0EDdEGAiQFqKQMAIAFCCIiFIgFC/wGDIAJBAWoxAACFp0EDdEGAiQFqKQMAIAFCCIiFIQEgAkECaiECIANBfmoiAw0ACwtBACABQn+FNwOIiQILZAEBfkEAQQApA4iJAiIAQjiGIABCgP4Dg0IohoQgAEKAgPwHg0IYhiAAQoCAgPgPg0IIhoSEIABCCIhCgICA+A+DIABCGIhCgID8B4OEIABCKIhCgP4DgyAAQjiIhISENwOACQsGAEGIiQILAgALCwsBAEGACAsECAAAAA==";
  var hash$f = "c5ac6c16";
  var wasmJson$f = {
  	name: name$f,
  	data: data$f,
  	hash: hash$f
  };

  const mutex$g = new Mutex();
  let wasmCache$g = null;
  const polyBuffer = new Uint8Array(8);
  function parsePoly(poly) {
      const errText = "Polynomial must be provided as a 16 char long hex string";
      if (typeof poly !== "string" || poly.length !== 16) {
          return { hi: 0, lo: 0, err: new Error(errText) };
      }
      const hi = Number(`0x${poly.slice(0, 8)}`);
      const lo = Number(`0x${poly.slice(8)}`);
      if (Number.isNaN(hi) || Number.isNaN(lo)) {
          return { hi, lo, err: new Error(errText) };
      }
      return { hi, lo, err: null };
  }
  function writePoly(arr, lo, hi) {
      // write in little-endian format
      const buffer = new DataView(arr);
      buffer.setUint32(0, lo, true);
      buffer.setUint32(4, hi, true);
  }
  /**
   * Calculates CRC-64 hash
   * @param data Input data (string, Buffer or TypedArray)
   * @param polynomial Input polynomial (defaults to 'c96c5795d7870f42' - ECMA)
   * @returns Computed hash as a hexadecimal string
   */
  function crc64(data, polynomial = "c96c5795d7870f42") {
      const { hi, lo, err } = parsePoly(polynomial);
      if (err !== null) {
          return Promise.reject(err);
      }
      if (wasmCache$g === null) {
          return lockedCreate(mutex$g, wasmJson$f, 8).then((wasm) => {
              wasmCache$g = wasm;
              writePoly(polyBuffer.buffer, lo, hi);
              wasmCache$g.writeMemory(polyBuffer);
              return wasmCache$g.calculate(data);
          });
      }
      try {
          writePoly(polyBuffer.buffer, lo, hi);
          wasmCache$g.writeMemory(polyBuffer);
          const hash = wasmCache$g.calculate(data);
          return Promise.resolve(hash);
      }
      catch (err) {
          return Promise.reject(err);
      }
  }
  /**
   * Creates a new CRC-64 hash instance
   * @param polynomial Input polynomial (defaults to 'c96c5795d7870f42' - ECMA)
   */
  function createCRC64(polynomial = "c96c5795d7870f42") {
      const { hi, lo, err } = parsePoly(polynomial);
      if (err !== null) {
          return Promise.reject(err);
      }
      return WASMInterface(wasmJson$f, 8).then((wasm) => {
          const instanceBuffer = new Uint8Array(8);
          writePoly(instanceBuffer.buffer, lo, hi);
          wasm.writeMemory(instanceBuffer);
          wasm.init();
          const obj = {
              init: () => {
                  wasm.writeMemory(instanceBuffer);
                  wasm.init();
                  return obj;
              },
              update: (data) => {
                  wasm.update(data);
                  return obj;
              },
              // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
              digest: (outputType) => wasm.digest(outputType),
              save: () => wasm.save(),
              load: (data) => {
                  wasm.load(data);
                  return obj;
              },
              blockSize: 8,
              digestSize: 8,
          };
          return obj;
      });
  }

  var name$e = "md4";
  var data$e = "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";
  var hash$e = "bd8ce7c7";
  var wasmJson$e = {
  	name: name$e,
  	data: data$e,
  	hash: hash$e
  };

  const mutex$f = new Mutex();
  let wasmCache$f = null;
  /**
   * Calculates MD4 hash
   * @param data Input data (string, Buffer or TypedArray)
   * @returns Computed hash as a hexadecimal string
   */
  function md4(data) {
      if (wasmCache$f === null) {
          return lockedCreate(mutex$f, wasmJson$e, 16).then((wasm) => {
              wasmCache$f = wasm;
              return wasmCache$f.calculate(data);
          });
      }
      try {
          const hash = wasmCache$f.calculate(data);
          return Promise.resolve(hash);
      }
      catch (err) {
          return Promise.reject(err);
      }
  }
  /**
   * Creates a new MD4 hash instance
   */
  function createMD4() {
      return WASMInterface(wasmJson$e, 16).then((wasm) => {
          wasm.init();
          const obj = {
              init: () => {
                  wasm.init();
                  return obj;
              },
              update: (data) => {
                  wasm.update(data);
                  return obj;
              },
              // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
              digest: (outputType) => wasm.digest(outputType),
              save: () => wasm.save(),
              load: (data) => {
                  wasm.load(data);
                  return obj;
              },
              blockSize: 64,
              digestSize: 16,
          };
          return obj;
      });
  }

  var name$d = "md5";
  var data$d = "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";
  var hash$d = "e6508e4b";
  var wasmJson$d = {
  	name: name$d,
  	data: data$d,
  	hash: hash$d
  };

  const mutex$e = new Mutex();
  let wasmCache$e = null;
  /**
   * Calculates MD5 hash
   * @param data Input data (string, Buffer or TypedArray)
   * @returns Computed hash as a hexadecimal string
   */
  function md5(data) {
      if (wasmCache$e === null) {
          return lockedCreate(mutex$e, wasmJson$d, 16).then((wasm) => {
              wasmCache$e = wasm;
              return wasmCache$e.calculate(data);
          });
      }
      try {
          const hash = wasmCache$e.calculate(data);
          return Promise.resolve(hash);
      }
      catch (err) {
          return Promise.reject(err);
      }
  }
  /**
   * Creates a new MD5 hash instance
   */
  function createMD5() {
      return WASMInterface(wasmJson$d, 16).then((wasm) => {
          wasm.init();
          const obj = {
              init: () => {
                  wasm.init();
                  return obj;
              },
              update: (data) => {
                  wasm.update(data);
                  return obj;
              },
              // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
              digest: (outputType) => wasm.digest(outputType),
              save: () => wasm.save(),
              load: (data) => {
                  wasm.load(data);
                  return obj;
              },
              blockSize: 64,
              digestSize: 16,
          };
          return obj;
      });
  }

  var name$c = "sha1";
  var data$c = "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";
  var hash$c = "6b530c24";
  var wasmJson$c = {
  	name: name$c,
  	data: data$c,
  	hash: hash$c
  };

  const mutex$d = new Mutex();
  let wasmCache$d = null;
  /**
   * Calculates SHA-1 hash
   * @param data Input data (string, Buffer or TypedArray)
   * @returns Computed hash as a hexadecimal string
   */
  function sha1(data) {
      if (wasmCache$d === null) {
          return lockedCreate(mutex$d, wasmJson$c, 20).then((wasm) => {
              wasmCache$d = wasm;
              return wasmCache$d.calculate(data);
          });
      }
      try {
          const hash = wasmCache$d.calculate(data);
          return Promise.resolve(hash);
      }
      catch (err) {
          return Promise.reject(err);
      }
  }
  /**
   * Creates a new SHA-1 hash instance
   */
  function createSHA1() {
      return WASMInterface(wasmJson$c, 20).then((wasm) => {
          wasm.init();
          const obj = {
              init: () => {
                  wasm.init();
                  return obj;
              },
              update: (data) => {
                  wasm.update(data);
                  return obj;
              },
              // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
              digest: (outputType) => wasm.digest(outputType),
              save: () => wasm.save(),
              load: (data) => {
                  wasm.load(data);
                  return obj;
              },
              blockSize: 64,
              digestSize: 20,
          };
          return obj;
      });
  }

  var name$b = "sha3";
  var data$b = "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";
  var hash$b = "fb24e536";
  var wasmJson$b = {
  	name: name$b,
  	data: data$b,
  	hash: hash$b
  };

  const mutex$c = new Mutex();
  let wasmCache$c = null;
  function validateBits$1(bits) {
      if (![224, 256, 384, 512].includes(bits)) {
          return new Error("Invalid variant! Valid values: 224, 256, 384, 512");
      }
      return null;
  }
  /**
   * Calculates SHA-3 hash
   * @param data Input data (string, Buffer or TypedArray)
   * @param bits Number of output bits. Valid values: 224, 256, 384, 512
   * @returns Computed hash as a hexadecimal string
   */
  function sha3(data, bits = 512) {
      if (validateBits$1(bits)) {
          return Promise.reject(validateBits$1(bits));
      }
      const hashLength = bits / 8;
      if (wasmCache$c === null || wasmCache$c.hashLength !== hashLength) {
          return lockedCreate(mutex$c, wasmJson$b, hashLength).then((wasm) => {
              wasmCache$c = wasm;
              return wasmCache$c.calculate(data, bits, 0x06);
          });
      }
      try {
          const hash = wasmCache$c.calculate(data, bits, 0x06);
          return Promise.resolve(hash);
      }
      catch (err) {
          return Promise.reject(err);
      }
  }
  /**
   * Creates a new SHA-3 hash instance
   * @param bits Number of output bits. Valid values: 224, 256, 384, 512
   */
  function createSHA3(bits = 512) {
      if (validateBits$1(bits)) {
          return Promise.reject(validateBits$1(bits));
      }
      const outputSize = bits / 8;
      return WASMInterface(wasmJson$b, outputSize).then((wasm) => {
          wasm.init(bits);
          const obj = {
              init: () => {
                  wasm.init(bits);
                  return obj;
              },
              update: (data) => {
                  wasm.update(data);
                  return obj;
              },
              // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
              digest: (outputType) => wasm.digest(outputType, 0x06),
              save: () => wasm.save(),
              load: (data) => {
                  wasm.load(data);
                  return obj;
              },
              blockSize: 200 - 2 * outputSize,
              digestSize: outputSize,
          };
          return obj;
      });
  }

  const mutex$b = new Mutex();
  let wasmCache$b = null;
  function validateBits(bits) {
      if (![224, 256, 384, 512].includes(bits)) {
          return new Error("Invalid variant! Valid values: 224, 256, 384, 512");
      }
      return null;
  }
  /**
   * Calculates Keccak hash
   * @param data Input data (string, Buffer or TypedArray)
   * @param bits Number of output bits. Valid values: 224, 256, 384, 512
   * @returns Computed hash as a hexadecimal string
   */
  function keccak(data, bits = 512) {
      if (validateBits(bits)) {
          return Promise.reject(validateBits(bits));
      }
      const hashLength = bits / 8;
      if (wasmCache$b === null || wasmCache$b.hashLength !== hashLength) {
          return lockedCreate(mutex$b, wasmJson$b, hashLength).then((wasm) => {
              wasmCache$b = wasm;
              return wasmCache$b.calculate(data, bits, 0x01);
          });
      }
      try {
          const hash = wasmCache$b.calculate(data, bits, 0x01);
          return Promise.resolve(hash);
      }
      catch (err) {
          return Promise.reject(err);
      }
  }
  /**
   * Creates a new Keccak hash instance
   * @param bits Number of output bits. Valid values: 224, 256, 384, 512
   */
  function createKeccak(bits = 512) {
      if (validateBits(bits)) {
          return Promise.reject(validateBits(bits));
      }
      const outputSize = bits / 8;
      return WASMInterface(wasmJson$b, outputSize).then((wasm) => {
          wasm.init(bits);
          const obj = {
              init: () => {
                  wasm.init(bits);
                  return obj;
              },
              update: (data) => {
                  wasm.update(data);
                  return obj;
              },
              // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
              digest: (outputType) => wasm.digest(outputType, 0x01),
              save: () => wasm.save(),
              load: (data) => {
                  wasm.load(data);
                  return obj;
              },
              blockSize: 200 - 2 * outputSize,
              digestSize: outputSize,
          };
          return obj;
      });
  }

  var name$a = "sha256";
  var data$a = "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c2pBx6KerX1qIhkgASADcyACcSABIANxcyABQR53IAFBE3dzIAFBCndzaiAaaiICaiIJIBMgEnNxIBJzaiAJQRp3IAlBFXdzIAlBB3dzakHRxqk2aiIaIAIgAXMgA3EgAiABcXMgAkEedyACQRN3cyACQQp3c2ogGGoiA2oiESAJIBNzcSATc2ogEUEadyARQRV3cyARQQd3c2pB59KkoQFqIhggAyACcyABcSADIAJxcyADQR53IANBE3dzIANBCndzaiAUaiIBaiISIBEgCXNxIAlzaiASQRp3IBJBFXdzIBJBB3dzakGFldy9AmoiFCABIANzIAJxIAEgA3FzIAFBHncgAUETd3MgAUEKd3NqIBdqIgJqIhMgI2ogJiASaiAiIBFqICUgCWogEyASIBFzcSARc2ogE0EadyATQRV3cyATQQd3c2pBuMLs8AJqIhcgAiABcyADcSACIAFxcyACQR53IAJBE3dzIAJBCndzaiAZaiIDaiIJIBMgEnNxIBJzaiAJQRp3IAlBFXdzIAlBB3dzakH827HpBGoiGSADIAJzIAFxIAMgAnFzIANBHncgA0ETd3MgA0EKd3NqIBpqIgFqIhEgCSATc3EgE3NqIBFBGncgEUEVd3MgEUEHd3NqQZOa4JkFaiIaIAEgA3MgAnEgASADcXMgAUEedyABQRN3cyABQQp3c2ogGGoiAmoiEiARIAlzcSAJc2ogEkEadyASQRV3cyASQQd3c2pB1OapqAZqIhggAiABcyADcSACIAFxcyACQR53IAJBE3dzIAJBCndzaiAUaiIDaiITaiAoIBJqICQgEWogJyAJaiATIBIgEXNxIBFzaiATQRp3IBNBFXdzIBNBB3dzakG7laizB2oiFCADIAJzIAFxIAMgAnFzIANBHncgA0ETd3MgA0EKd3NqIBdqIgFqIgkgEyASc3EgEnNqIAlBGncgCUEVd3MgCUEHd3NqQa6Si454aiIXIAEgA3MgAnEgASADcXMgAUEedyABQRN3cyABQQp3c2ogGWoiAmoiESAJIBNzcSATc2ogEUEadyARQRV3cyARQQd3c2pBhdnIk3lqIhkgAiABcyADcSACIAFxcyACQR53IAJBE3dzIAJBCndzaiAaaiIDaiISIBEgCXNxIAlzaiASQRp3IBJBFXdzIBJBB3dzakGh0f+VemoiGiADIAJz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";
  var hash$a = "8c18dd94";
  var wasmJson$a = {
  	name: name$a,
  	data: data$a,
  	hash: hash$a
  };

  const mutex$a = new Mutex();
  let wasmCache$a = null;
  /**
   * Calculates SHA-2 (SHA-224) hash
   * @param data Input data (string, Buffer or TypedArray)
   * @returns Computed hash as a hexadecimal string
   */
  function sha224(data) {
      if (wasmCache$a === null) {
          return lockedCreate(mutex$a, wasmJson$a, 28).then((wasm) => {
              wasmCache$a = wasm;
              return wasmCache$a.calculate(data, 224);
          });
      }
      try {
          const hash = wasmCache$a.calculate(data, 224);
          return Promise.resolve(hash);
      }
      catch (err) {
          return Promise.reject(err);
      }
  }
  /**
   * Creates a new SHA-2 (SHA-224) hash instance
   */
  function createSHA224() {
      return WASMInterface(wasmJson$a, 28).then((wasm) => {
          wasm.init(224);
          const obj = {
              init: () => {
                  wasm.init(224);
                  return obj;
              },
              update: (data) => {
                  wasm.update(data);
                  return obj;
              },
              // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
              digest: (outputType) => wasm.digest(outputType),
              save: () => wasm.save(),
              load: (data) => {
                  wasm.load(data);
                  return obj;
              },
              blockSize: 64,
              digestSize: 28,
          };
          return obj;
      });
  }

  const mutex$9 = new Mutex();
  let wasmCache$9 = null;
  /**
   * Calculates SHA-2 (SHA-256) hash
   * @param data Input data (string, Buffer or TypedArray)
   * @returns Computed hash as a hexadecimal string
   */
  function sha256(data) {
      if (wasmCache$9 === null) {
          return lockedCreate(mutex$9, wasmJson$a, 32).then((wasm) => {
              wasmCache$9 = wasm;
              return wasmCache$9.calculate(data, 256);
          });
      }
      try {
          const hash = wasmCache$9.calculate(data, 256);
          return Promise.resolve(hash);
      }
      catch (err) {
          return Promise.reject(err);
      }
  }
  /**
   * Creates a new SHA-2 (SHA-256) hash instance
   */
  function createSHA256() {
      return WASMInterface(wasmJson$a, 32).then((wasm) => {
          wasm.init(256);
          const obj = {
              init: () => {
                  wasm.init(256);
                  return obj;
              },
              update: (data) => {
                  wasm.update(data);
                  return obj;
              },
              // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
              digest: (outputType) => wasm.digest(outputType),
              save: () => wasm.save(),
              load: (data) => {
                  wasm.load(data);
                  return obj;
              },
              blockSize: 64,
              digestSize: 32,
          };
          return obj;
      });
  }

  var name$9 = "sha512";
  var data$9 = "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";
  var hash$9 = "f2e40eb1";
  var wasmJson$9 = {
  	name: name$9,
  	data: data$9,
  	hash: hash$9
  };

  const mutex$8 = new Mutex();
  let wasmCache$8 = null;
  /**
   * Calculates SHA-2 (SHA-384) hash
   * @param data Input data (string, Buffer or TypedArray)
   * @returns Computed hash as a hexadecimal string
   */
  function sha384(data) {
      if (wasmCache$8 === null) {
          return lockedCreate(mutex$8, wasmJson$9, 48).then((wasm) => {
              wasmCache$8 = wasm;
              return wasmCache$8.calculate(data, 384);
          });
      }
      try {
          const hash = wasmCache$8.calculate(data, 384);
          return Promise.resolve(hash);
      }
      catch (err) {
          return Promise.reject(err);
      }
  }
  /**
   * Creates a new SHA-2 (SHA-384) hash instance
   */
  function createSHA384() {
      return WASMInterface(wasmJson$9, 48).then((wasm) => {
          wasm.init(384);
          const obj = {
              init: () => {
                  wasm.init(384);
                  return obj;
              },
              update: (data) => {
                  wasm.update(data);
                  return obj;
              },
              // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
              digest: (outputType) => wasm.digest(outputType),
              save: () => wasm.save(),
              load: (data) => {
                  wasm.load(data);
                  return obj;
              },
              blockSize: 128,
              digestSize: 48,
          };
          return obj;
      });
  }

  const mutex$7 = new Mutex();
  let wasmCache$7 = null;
  /**
   * Calculates SHA-2 (SHA-512) hash
   * @param data Input data (string, Buffer or TypedArray)
   * @returns Computed hash as a hexadecimal string
   */
  function sha512(data) {
      if (wasmCache$7 === null) {
          return lockedCreate(mutex$7, wasmJson$9, 64).then((wasm) => {
              wasmCache$7 = wasm;
              return wasmCache$7.calculate(data, 512);
          });
      }
      try {
          const hash = wasmCache$7.calculate(data, 512);
          return Promise.resolve(hash);
      }
      catch (err) {
          return Promise.reject(err);
      }
  }
  /**
   * Creates a new SHA-2 (SHA-512) hash instance
   */
  function createSHA512() {
      return WASMInterface(wasmJson$9, 64).then((wasm) => {
          wasm.init(512);
          const obj = {
              init: () => {
                  wasm.init(512);
                  return obj;
              },
              update: (data) => {
                  wasm.update(data);
                  return obj;
              },
              // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
              digest: (outputType) => wasm.digest(outputType),
              save: () => wasm.save(),
              load: (data) => {
                  wasm.load(data);
                  return obj;
              },
              blockSize: 128,
              digestSize: 64,
          };
          return obj;
      });
  }

  var name$8 = "xxhash32";
  var data$8 = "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";
  var hash$8 = "4bb12485";
  var wasmJson$8 = {
  	name: name$8,
  	data: data$8,
  	hash: hash$8
  };

  const mutex$6 = new Mutex();
  let wasmCache$6 = null;
  function validateSeed$3(seed) {
      if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
          return new Error("Seed must be a valid 32-bit long unsigned integer.");
      }
      return null;
  }
  /**
   * Calculates xxHash32 hash
   * @param data Input data (string, Buffer or TypedArray)
   * @param seed Number used to initialize the internal state of the algorithm (defaults to 0)
   * @returns Computed hash as a hexadecimal string
   */
  function xxhash32(data, seed = 0) {
      if (validateSeed$3(seed)) {
          return Promise.reject(validateSeed$3(seed));
      }
      if (wasmCache$6 === null) {
          return lockedCreate(mutex$6, wasmJson$8, 4).then((wasm) => {
              wasmCache$6 = wasm;
              return wasmCache$6.calculate(data, seed);
          });
      }
      try {
          const hash = wasmCache$6.calculate(data, seed);
          return Promise.resolve(hash);
      }
      catch (err) {
          return Promise.reject(err);
      }
  }
  /**
   * Creates a new xxHash32 hash instance
   * @param data Input data (string, Buffer or TypedArray)
   * @param seed Number used to initialize the internal state of the algorithm (defaults to 0)
   */
  function createXXHash32(seed = 0) {
      if (validateSeed$3(seed)) {
          return Promise.reject(validateSeed$3(seed));
      }
      return WASMInterface(wasmJson$8, 4).then((wasm) => {
          wasm.init(seed);
          const obj = {
              init: () => {
                  wasm.init(seed);
                  return obj;
              },
              update: (data) => {
                  wasm.update(data);
                  return obj;
              },
              // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
              digest: (outputType) => wasm.digest(outputType),
              save: () => wasm.save(),
              load: (data) => {
                  wasm.load(data);
                  return obj;
              },
              blockSize: 16,
              digestSize: 4,
          };
          return obj;
      });
  }

  var name$7 = "xxhash64";
  var data$7 = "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";
  var hash$7 = "177fbfa3";
  var wasmJson$7 = {
  	name: name$7,
  	data: data$7,
  	hash: hash$7
  };

  const mutex$5 = new Mutex();
  let wasmCache$5 = null;
  const seedBuffer$2 = new Uint8Array(8);
  function validateSeed$2(seed) {
      if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
          return new Error("Seed must be given as two valid 32-bit long unsigned integers (lo + high).");
      }
      return null;
  }
  function writeSeed$2(arr, low, high) {
      // write in little-endian format
      const buffer = new DataView(arr);
      buffer.setUint32(0, low, true);
      buffer.setUint32(4, high, true);
  }
  /**
   * Calculates xxHash64 hash
   * @param data Input data (string, Buffer or TypedArray)
   * @param seedLow Lower 32 bits of the number used to
   *  initialize the internal state of the algorithm (defaults to 0)
   * @param seedHigh Higher 32 bits of the number used to
   *  initialize the internal state of the algorithm (defaults to 0)
   * @returns Computed hash as a hexadecimal string
   */
  function xxhash64(data, seedLow = 0, seedHigh = 0) {
      if (validateSeed$2(seedLow)) {
          return Promise.reject(validateSeed$2(seedLow));
      }
      if (validateSeed$2(seedHigh)) {
          return Promise.reject(validateSeed$2(seedHigh));
      }
      if (wasmCache$5 === null) {
          return lockedCreate(mutex$5, wasmJson$7, 8).then((wasm) => {
              wasmCache$5 = wasm;
              writeSeed$2(seedBuffer$2.buffer, seedLow, seedHigh);
              wasmCache$5.writeMemory(seedBuffer$2);
              return wasmCache$5.calculate(data);
          });
      }
      try {
          writeSeed$2(seedBuffer$2.buffer, seedLow, seedHigh);
          wasmCache$5.writeMemory(seedBuffer$2);
          const hash = wasmCache$5.calculate(data);
          return Promise.resolve(hash);
      }
      catch (err) {
          return Promise.reject(err);
      }
  }
  /**
   * Creates a new xxHash64 hash instance
   * @param seedLow Lower 32 bits of the number used to
   *  initialize the internal state of the algorithm (defaults to 0)
   * @param seedHigh Higher 32 bits of the number used to
   *  initialize the internal state of the algorithm (defaults to 0)
   */
  function createXXHash64(seedLow = 0, seedHigh = 0) {
      if (validateSeed$2(seedLow)) {
          return Promise.reject(validateSeed$2(seedLow));
      }
      if (validateSeed$2(seedHigh)) {
          return Promise.reject(validateSeed$2(seedHigh));
      }
      return WASMInterface(wasmJson$7, 8).then((wasm) => {
          const instanceBuffer = new Uint8Array(8);
          writeSeed$2(instanceBuffer.buffer, seedLow, seedHigh);
          wasm.writeMemory(instanceBuffer);
          wasm.init();
          const obj = {
              init: () => {
                  wasm.writeMemory(instanceBuffer);
                  wasm.init();
                  return obj;
              },
              update: (data) => {
                  wasm.update(data);
                  return obj;
              },
              // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
              digest: (outputType) => wasm.digest(outputType),
              save: () => wasm.save(),
              load: (data) => {
                  wasm.load(data);
                  return obj;
              },
              blockSize: 32,
              digestSize: 8,
          };
          return obj;
      });
  }

  var name$6 = "xxhash3";
  var data$6 = "AGFzbQEAAAABNAhgAAF/YAR/f39/AGAHf39/f39/fwBgBH9+fn4BfmAEf39/fgF+YAN/f34BfmAAAGABfwADDg0AAQIDBAUFBQYHBgAGBQQBAQICBg4CfwFBwI4FC38AQcAJCwdwCAZtZW1vcnkCAA5IYXNoX0dldEJ1ZmZlcgAACUhhc2hfSW5pdAAIC0hhc2hfVXBkYXRlAAkKSGFzaF9GaW5hbAAKDUhhc2hfR2V0U3RhdGUACw5IYXNoX0NhbGN1bGF0ZQAMClNUQVRFX1NJWkUDAQr6QQ0FAEGACgvkAwMPfgF/AX4CQCADRQ0AIAApAzAhBCAAKQM4IQUgACkDICEGIAApAyghByAAKQMQIQggACkDGCEJIAApAwAhCiAAKQMIIQsDQCAFIAFBMGopAwAiDHwgAkE4aikDACABQThqKQMAIg2FIgVCIIggBUL/////D4N+fCEFIAcgAUEgaikDACIOfCACQShqKQMAIAFBKGopAwAiD4UiB0IgiCAHQv////8Pg358IQcgCSABQRBqKQMAIhB8IAJBGGopAwAgAUEYaikDACIRhSIJQiCIIAlC/////w+DfnwhCSALIAEpAwAiEnwgAkEIaiITKQMAIAFBCGopAwAiFIUiC0IgiCALQv////8Pg358IQsgAkEwaikDACAMhSIMQiCIIAxC/////w+DfiAEfCANfCEEIAJBIGopAwAgDoUiDEIgiCAMQv////8Pg34gBnwgD3whBiACQRBqKQMAIBCFIgxCIIggDEL/////D4N+IAh8IBF8IQggAikDACAShSIMQiCIIAxC/////w+DfiAKfCAUfCEKIAFBwABqIQEgEyECIANBf2oiAw0ACyAAIAk3AxggACAKNwMAIAAgCzcDCCAAIAc3AyggACAINwMQIAAgBTcDOCAAIAY3AyAgACAENwMwCwveAgIBfwF+AkAgBCACIAEoAgAiB2siAkkNACAAIAMgBSAHQQN0aiACEAEgACAFIAZqIgcpAwAgACkDACIIQi+IhSAIhUKx893xCX43AwAgACAHKQMIIAApAwgiCEIviIUgCIVCsfPd8Ql+NwMIIAAgBykDECAAKQMQIghCL4iFIAiFQrHz3fEJfjcDECAAIAcpAxggACkDGCIIQi+IhSAIhUKx893xCX43AxggACAHKQMgIAApAyAiCEIviIUgCIVCsfPd8Ql+NwMgIAAgBykDKCAAKQMoIghCL4iFIAiFQrHz3fEJfjcDKCAAIAcpAzAgACkDMCIIQi+IhSAIhUKx893xCX43AzAgACAHKQM4IAApAzgiCEIviIUgCIVCsfPd8Ql+NwM4IAAgAyACQQZ0aiAFIAQgAmsiBxABIAEgBzYCAA8LIAAgAyAFIAdBA3RqIAQQASABIAcgBGo2AgALhQEBAX8gAiABhSADpyIEQRh0IARBgP4DcUEIdHIgBEEIdkGA/gNxIARBGHZycq1CIIYgA4V9QQA1AoCMAUIghiAAQfyLAWo1AgCEhSIDQjGJIANCGImFIAOFQqW+4/TRjIfZn39+IgNCI4ggAK18IAOFQqW+4/TRjIfZn39+IgNCHIggA4ULZwAgAiABc60gA3wiA0IhiEEALQCAjAFBEHQgAEEIdHIgAEEBdkGAjAFqLQAAQRh0ciAAQf+LAWotAAByrYUgA4VCz9bTvtLHq9lCfiIDQh2IIAOFQvnz3fGZ9pmrFn4iA0IgiCADhQuJAwEEfgJAIABBCUkNAEEAKQOAjAEgASkDICABKQMYhSACfIUiA0I4hiADQoD+A4NCKIaEIANCgID8B4NCGIYgA0KAgID4D4NCCIaEhCADQgiIQoCAgPgPgyADQhiIQoCA/AeDhCADQiiIQoD+A4MgA0I4iISEhCAArXwgAEH4iwFqKQMAIAEpAzAgASkDKIUgAn2FIgJ8IAJC/////w+DIgQgA0IgiCIFfiIGQv////8PgyACQiCIIgIgA0L/////D4MiA358IAQgA34iA0IgiHwiBEIghiADQv////8Pg4QgBkIgiCACIAV+fCAEQiCIfIV8IgNCJYggA4VC+fPd8ZnymasWfiIDQiCIIAOFDwsCQCAAQQRJDQAgACABQQhqKQMAIAFBEGopAwAgAhADDwsCQCAARQ0AIAAgASgCACABQQRqKAIAIAIQBA8LIAEpAzggASkDQIUgAoUiA0IhiCADhULP1tO+0ser2UJ+IgNCHYggA4VC+fPd8Zn2masWfiIDQiCIIAOFC94IAQZ+IACtQoeVr6+Ytt6bnn9+IQMCQCAAQSFJDQACQCAAQcEASQ0AAkAgAEHhAEkNACABKQNoIAJ9QQApA7iMAYUiBEL/////D4MiBSABKQNgIAJ8QQApA7CMAYUiBkIgiCIHfiIIQv////8PgyAEQiCIIgQgBkL/////D4MiBn58IAUgBn4iBUIgiHwiBkIghiAFQv////8Pg4QgCEIgiCAEIAd+fCAGQiCIfIUgA3wgASkDeCACfSAAQciLAWopAwCFIgNC/////w+DIgQgASkDcCACfCAAQcCLAWopAwCFIgVCIIgiBn4iB0L/////D4MgA0IgiCIDIAVC/////w+DIgV+fCAEIAV+IgRCIIh8IgVCIIYgBEL/////D4OEIAdCIIggAyAGfnwgBUIgiHyFfCEDCyABKQNIIAJ9QQApA6iMAYUiBEL/////D4MiBSABKQNAIAJ8QQApA6CMAYUiBkIgiCIHfiIIQv////8PgyAEQiCIIgQgBkL/////D4MiBn58IAUgBn4iBUIgiHwiBkIghiAFQv////8Pg4QgCEIgiCAEIAd+fCAGQiCIfIUgA3wgASkDWCACfSAAQdiLAWopAwCFIgNC/////w+DIgQgASkDUCACfCAAQdCLAWopAwCFIgVCIIgiBn4iB0L/////D4MgA0IgiCIDIAVC/////w+DIgV+fCAEIAV+IgRCIIh8IgVCIIYgBEL/////D4OEIAdCIIggAyAGfnwgBUIgiHyFfCEDCyABKQMoIAJ9QQApA5iMAYUiBEL/////D4MiBSABKQMgIAJ8QQApA5CMAYUiBkIgiCIHfiIIQv////8PgyAEQiCIIgQgBkL/////D4MiBn58IAUgBn4iBUIgiHwiBkIghiAFQv////8Pg4QgCEIgiCAEIAd+fCAGQiCIfIUgA3wgASkDOCACfSAAQeiLAWopAwCFIgNC/////w+DIgQgASkDMCACfCAAQeCLAWopAwCFIgVCIIgiBn4iB0L/////D4MgA0IgiCIDIAVC/////w+DIgV+fCAEIAV+IgRCIIh8IgVCIIYgBEL/////D4OEIAdCIIggAyAGfnwgBUIgiHyFfCEDCyABKQMIIAJ9QQApA4iMAYUiBEL/////D4MiBSABKQMAIAJ8QQApA4CMAYUiBkIgiCIHfiIIQv////8PgyAEQiCIIgQgBkL/////D4MiBn58IAUgBn4iBUIgiHwiBkIghiAFQv////8Pg4QgCEIgiCAEIAd+fCAGQiCIfIUgA3wgASkDGCACfSAAQfiLAWopAwCFIgNC/////w+DIgQgASkDECACfCAAQfCLAWopAwCFIgJCIIgiBX4iBkL/////D4MgA0IgiCIDIAJC/////w+DIgJ+fCAEIAJ+IgJCIIh8IgRCIIYgAkL/////D4OEIAZCIIggAyAFfnwgBEIgiHyFfCICQiWIIAKFQvnz3fGZ8pmrFn4iAkIgiCAChQv8CgQBfwV+An8BfkEAIQMgASkDeCACfUEAKQP4jAGFIgRC/////w+DIgUgASkDcCACfEEAKQPwjAGFIgZCIIgiB34iCEL/////D4MgBEIgiCIEIAZC/////w+DIgZ+fCAFIAZ+IgVCIIh8IgZCIIYgBUL/////D4OEIAhCIIggBCAHfnwgBkIgiHyFIAEpA2ggAn1BACkD6IwBhSIEQv////8PgyIFIAEpA2AgAnxBACkD4IwBhSIGQiCIIgd+IghC/////w+DIARCIIgiBCAGQv////8PgyIGfnwgBSAGfiIFQiCIfCIGQiCGIAVC/////w+DhCAIQiCIIAQgB358IAZCIIh8hSABKQNYIAJ9QQApA9iMAYUiBEL/////D4MiBSABKQNQIAJ8QQApA9CMAYUiBkIgiCIHfiIIQv////8PgyAEQiCIIgQgBkL/////D4MiBn58IAUgBn4iBUIgiHwiBkIghiAFQv////8Pg4QgCEIgiCAEIAd+fCAGQiCIfIUgASkDSCACfUEAKQPIjAGFIgRC/////w+DIgUgASkDQCACfEEAKQPAjAGFIgZCIIgiB34iCEL/////D4MgBEIgiCIEIAZC/////w+DIgZ+fCAFIAZ+IgVCIIh8IgZCIIYgBUL/////D4OEIAhCIIggBCAHfnwgBkIgiHyFIAEpAzggAn1BACkDuIwBhSIEQv////8PgyIFIAEpAzAgAnxBACkDsIwBhSIGQiCIIgd+IghC/////w+DIARCIIgiBCAGQv////8PgyIGfnwgBSAGfiIFQiCIfCIGQiCGIAVC/////w+DhCAIQiCIIAQgB358IAZCIIh8hSABKQMoIAJ9QQApA6iMAYUiBEL/////D4MiBSABKQMgIAJ8QQApA6CMAYUiBkIgiCIHfiIIQv////8PgyAEQiCIIgQgBkL/////D4MiBn58IAUgBn4iBUIgiHwiBkIghiAFQv////8Pg4QgCEIgiCAEIAd+fCAGQiCIfIUgASkDGCACfUEAKQOYjAGFIgRC/////w+DIgUgASkDECACfEEAKQOQjAGFIgZCIIgiB34iCEL/////D4MgBEIgiCIEIAZC/////w+DIgZ+fCAFIAZ+IgVCIIh8IgZCIIYgBUL/////D4OEIAhCIIggBCAHfnwgBkIgiHyFIAEpAwggAn1BACkDiIwBhSIEQv////8PgyIFIAEpAwAgAnxBACkDgIwBhSIGQiCIIgd+IghC/////w+DIARCIIgiBCAGQv////8PgyIGfnwgBSAGfiIFQiCIfCIGQiCGIAVC/////w+DhCAIQiCIIAQgB358IAZCIIh8hSAArUKHla+vmLbem55/fnx8fHx8fHx8IgRCJYggBIVC+fPd8ZnymasWfiIEQiCIIASFIQQCQCAAQZABSA0AIABBBHZBeGohCQNAIAEgA2oiCkELaikDACACfSADQYiNAWopAwCFIgVC/////w+DIgYgCkEDaikDACACfCADQYCNAWopAwCFIgdCIIgiCH4iC0L/////D4MgBUIgiCIFIAdC/////w+DIgd+fCAGIAd+IgZCIIh8IgdCIIYgBkL/////D4OEIAtCIIggBSAIfnwgB0IgiHyFIAR8IQQgA0EQaiEDIAlBf2oiCQ0ACwsgASkDfyACfSAAQfiLAWopAwCFIgVC/////w+DIgYgASkDdyACfCAAQfCLAWopAwCFIgJCIIgiB34iCEL/////D4MgBUIgiCIFIAJC/////w+DIgJ+fCAGIAJ+IgJCIIh8IgZCIIYgAkL/////D4OEIAhCIIggBSAHfnwgBkIgiHyFIAR8IgJCJYggAoVC+fPd8ZnymasWfiICQiCIIAKFC98FAgF+AX8CQAJAQQApA4AKIgBQRQ0AQYAIIQFCACEADAELAkBBACkDoI4BIABSDQBBACEBDAELQQAhAUEAQq+v79e895Kg/gAgAH03A/iLAUEAIABCxZbr+djShYIofDcD8IsBQQBCj/Hjja2P9JhOIAB9NwPoiwFBACAAQqus+MXV79HQfHw3A+CLAUEAQtOt1LKShbW0nn8gAH03A9iLAUEAIABCl5r0jvWWvO3JAHw3A9CLAUEAQsWDgv2v/8SxayAAfTcDyIsBQQAgAELqi7OdyOb09UN8NwPAiwFBAELIv/rLnJveueQAIAB9NwO4iwFBACAAQoqjgd/Ume2sMXw3A7CLAUEAQvm57738+MKnHSAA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QQApA4CKATcDACACQQApA4iKATcDCCACQQApA5CKATcDECACQQApA5iKATcDGCACQQApA6CKATcDICACQQApA6iKATcDKCACQQApA7CKASIFNwMwIAJBACkDuIoBIgY3AzgCQAJAQQAoAoCOASIHQcAASQ0AIAJBACgCiI4BNgJAIAIgAkHAAGpBACgCmI4BQYCMASAHQX9qQQZ2IANBACgCnI4BIgAQAiADIABqIgBBeWopAwAhCCAAKQMJIQkgACkDGSEKIAApAykhCyAHQcCLAWopAwAhBSAAKQMBIQwgB0HIiwFqKQMAIQYgB0HQiwFqKQMAIQ0gACkDESEOIAdB2IsBaikDACEPIAdB4IsBaikDACEQIAApAyEhESAHQeiLAWopAwAhEiACKQMAIRMgAikDECEUIAIpAyAhFSACKQMwIRYgAikDCCEXIAIpAxghGCACKQMoIRkgAiACKQM4IAdB8IsBaikDACIafCAAKQMxIAdB+IsBaikDACIbhSIcQiCIIBxC/////w+Dfnw3AzggGSAQfCARIBKFIhFCIIggEUL/////D4N+fCERIBggDXwgDiAPhSIOQiCIIA5C/////w+DfnwhDiAXIAV8IAwgBoUiDEIgiCAMQv////8Pg358IQwgGyAWIAsgGoUiC0IgiCALQv////8Pg358fCELIBIgFSAKIBCFIhBCIIggEEL/////D4N+fHwhECAPIBQgCSANhSINQiCIIA1C/////w+Dfnx8IRIgBiATIAggBYUiBUIgiCAFQv////8Pg358fCEIDAELIAdBwI0BaiEdQcAAIAdrIR4gAkHAAGohAAJAAkACQCAHQThNDQAgHiEfDAELAkACQEE4IAdrQQN2QQFqQQdxIh8NACACQcAAaiEAIB4hHwwBCyACQcAAaiEAIB9BA3QiICEfA0AgACAdKQMANwMAIABBCGohACAdQQhqIR0gH0F4aiIfDQALQcAAIAcgIGprIR8LAkAgBw0AA0AgACAdKQMANwMAIABBCGogHUEIaikDADcDACAAQRBqIB1BEGopAwA3AwAgAEEYaiAdQRhqKQMANwMAIABBIGogHUEgaikDADcDACAAQShqIB1BKGopAwA3AwAgAEEwaiAdQTBqKQMANwMAIABBOGogHUE4aikDADcDACAAQcAAaiEAIB1BwABqIR0gH0FAaiIfQQdLDQALCyAfRQ0BCyAfQX9qISECQCAfQQdxIiBFDQAgH0F4cSEfA0AgACAdLQAAOgAAIABBAWohACAdQQFqIR0gIEF/aiIgDQALCyAhQQdJDQADQCAAIB0pAAA3AAAgAEEIaiEAIB1BCGohHSAfQXhqIh8NAAsLIAJBwABqIB5qIR1BgIwBIQACQAJAAkAgB0EISQ0AAkAgB0E4akEDdkEBakEHcSIfDQAMAgsgH0EDdCEgQYCMASEAA0AgHSAAKQMANwMAIB1BCGohHSAAQQhqIQAgH0F/aiIfDQALIAcgIGshBwsgB0UNAQJAAkAgB0EHcSIgDQAgByEfDAELIAdBeHEhHwNAIB0gAC0AADoAACAdQQFqIR0gAEEBaiEAICBBf2oiIA0ACwsgB0EISQ0BCwNAIB0gACkAADcAACAdQQhqIR0gAEEIaiEAIB9BeGoiHw0ACwsgA0EAKAKcjgFqIgBBeWopAwAhCiAAKQMJIRMgACkDGSEUIAApAykhCyAAKQMBIQwgACkDESEOIAApAyEhESACKQMAIRUgAikDECEWIAIpAyAhFyACKQMIIRggAikDQCENIAIpA0ghDyACKQMYIRkgAikDUCESIAIpA1ghCCACKQMoIRogAikDYCEQIAIpA2ghCSACIAYgAikDcCIbfCAAKQMxIAIpA3giBoUiHEIgiCAcQv////8Pg358NwM4IBogEHwgESAJhSIRQiCIIBFC/////w+DfnwhESAZIBJ8IA4gCIUiDkIgiCAOQv////8Pg358IQ4gGCANfCAMIA+FIgxCIIggDEL/////D4N+fCEMIAYgCyAbhSILQiCIIAtC/////w+DfiAFfHwhCyAJIBcgFCAQhSIFQiCIIAVC/////w+Dfnx8IRAgCCAWIBMgEoUiBUIgiCAFQv////8Pg358fCESIA8gFSAKIA2FIgVCIIggBUL/////D4N+fHwhCAsgAykDQyACKQM4hSIFQv////8PgyIGIAMpAzsgC4UiC0IgiCINfiIPQv////8PgyAFQiCIIgUgC0L/////D4MiC358IAYgC34iBkIgiHwiC0IghiAGQv////8Pg4QgD0IgiCAFIA1+fCALQiCIfIUgAykDMyARhSIFQv////8PgyIGIAMpAysgEIUiC0IgiCINfiIPQv////8PgyAFQiCIIgUgC0L/////D4MiC358IAYgC34iBkIgiHwiC0IghiAGQv////8Pg4QgD0IgiCAFIA1+fCALQiCIfIUgAykDIyAOhSIFQv////8PgyIGIAMpAxsgEoUiC0IgiCINfiIPQv////8PgyAFQiCIIgUgC0L/////D4MiC358IAYgC34iBkIgiHwiC0IghiAGQv////8Pg4QgD0IgiCAFIA1+fCALQiCIfIUgAykDEyAMhSIFQv////8PgyIGIAMpAwsgCIUiC0IgiCINfiIPQv////8PgyAFQiCIIgUgC0L/////D4MiC358IAYgC34iBkIgiHwiC0IghiAGQv////8Pg4QgD0IgiCAFIA1+fCALQiCIfIUgBEKHla+vmLbem55/fnx8fHwiBEIliCAEhUL5893xmfKZqxZ+IgRCIIggBIUhBAwBCyAEpyEAAkBBACkDoI4BIgRQDQACQCAAQRBLDQAgAEGACCAEEAUhBAwCCwJAIABBgAFLDQAgAEGACCAEEAYhBAwCCyAAQYAIIAQQByEEDAELAkAgAEEQSw0AIAAgA0IAEAUhBAwBCwJAIABBgAFLDQAgACADQgAQBiEEDAELIAAgA0IAEAchBAtBACAEQjiGIARCgP4Dg0IohoQgBEKAgPwHg0IYhiAEQoCAgPgPg0IIhoSEIARCCIhCgICA+A+DIARCGIhCgID8B4OEIARCKIhCgP4DgyAEQjiIhISENwOACiABJAALBgBBgIoBCwIACwvMAQEAQYAIC8QBuP5sOSOkS758AYEs9yGtHN7UbemDkJfbckCkpLezZx/LeeZOzMDleIJa0H3M/3IhuAhGdPdDJI7gNZDmgTomTDwoUruRwwDLiNBlixtTLqNxZEiXog35TjgZ70ap3qzYqPp2P+OcND/53LvHxwtPHYpR4EvNtFkxyJ9+ydl4c2TqxayDNNPrw8WBoP/6E2PrFw3dUbfw2knTFlUmKdRonisWvlh9R6H8j/i40XrQMc5FyzqPlRYEKK/X+8q7S0B+QAIAAA==";
  var hash$6 = "5a2fbdbb";
  var wasmJson$6 = {
  	name: name$6,
  	data: data$6,
  	hash: hash$6
  };

  const mutex$4 = new Mutex();
  let wasmCache$4 = null;
  const seedBuffer$1 = new Uint8Array(8);
  function validateSeed$1(seed) {
      if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
          return new Error("Seed must be given as two valid 32-bit long unsigned integers (lo + high).");
      }
      return null;
  }
  function writeSeed$1(arr, low, high) {
      // write in little-endian format
      const buffer = new DataView(arr);
      buffer.setUint32(0, low, true);
      buffer.setUint32(4, high, true);
  }
  /**
   * Calculates xxHash3 hash
   * @param data Input data (string, Buffer or TypedArray)
   * @param seedLow Lower 32 bits of the number used to
   *  initialize the internal state of the algorithm (defaults to 0)
   * @param seedHigh Higher 32 bits of the number used to
   *  initialize the internal state of the algorithm (defaults to 0)
   * @returns Computed hash as a hexadecimal string
   */
  function xxhash3(data, seedLow = 0, seedHigh = 0) {
      if (validateSeed$1(seedLow)) {
          return Promise.reject(validateSeed$1(seedLow));
      }
      if (validateSeed$1(seedHigh)) {
          return Promise.reject(validateSeed$1(seedHigh));
      }
      if (wasmCache$4 === null) {
          return lockedCreate(mutex$4, wasmJson$6, 8).then((wasm) => {
              wasmCache$4 = wasm;
              writeSeed$1(seedBuffer$1.buffer, seedLow, seedHigh);
              wasmCache$4.writeMemory(seedBuffer$1);
              return wasmCache$4.calculate(data);
          });
      }
      try {
          writeSeed$1(seedBuffer$1.buffer, seedLow, seedHigh);
          wasmCache$4.writeMemory(seedBuffer$1);
          const hash = wasmCache$4.calculate(data);
          return Promise.resolve(hash);
      }
      catch (err) {
          return Promise.reject(err);
      }
  }
  /**
   * Creates a new xxHash3 hash instance
   * @param seedLow Lower 32 bits of the number used to
   *  initialize the internal state of the algorithm (defaults to 0)
   * @param seedHigh Higher 32 bits of the number used to
   *  initialize the internal state of the algorithm (defaults to 0)
   */
  function createXXHash3(seedLow = 0, seedHigh = 0) {
      if (validateSeed$1(seedLow)) {
          return Promise.reject(validateSeed$1(seedLow));
      }
      if (validateSeed$1(seedHigh)) {
          return Promise.reject(validateSeed$1(seedHigh));
      }
      return WASMInterface(wasmJson$6, 8).then((wasm) => {
          const instanceBuffer = new Uint8Array(8);
          writeSeed$1(instanceBuffer.buffer, seedLow, seedHigh);
          wasm.writeMemory(instanceBuffer);
          wasm.init();
          const obj = {
              init: () => {
                  wasm.writeMemory(instanceBuffer);
                  wasm.init();
                  return obj;
              },
              update: (data) => {
                  wasm.update(data);
                  return obj;
              },
              // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
              digest: (outputType) => wasm.digest(outputType),
              save: () => wasm.save(),
              load: (data) => {
                  wasm.load(data);
                  return obj;
              },
              blockSize: 512,
              digestSize: 8,
          };
          return obj;
      });
  }

  var name$5 = "xxhash128";
  var data$5 = "AGFzbQEAAAABKwdgAAF/YAR/f39/AGAHf39/f39/fwBgA39/fgF+YAR/f39+AGAAAGABfwADDQwAAQIDBAQEBQYFAAUFBAEBAgIGDgJ/AUHAjgULfwBBwAkLB3AIBm1lbW9yeQIADkhhc2hfR2V0QnVmZmVyAAAJSGFzaF9Jbml0AAcLSGFzaF9VcGRhdGUACApIYXNoX0ZpbmFsAAkNSGFzaF9HZXRTdGF0ZQAKDkhhc2hfQ2FsY3VsYXRlAAsKU1RBVEVfU0laRQMBCqBNDAUAQYAKC+QDAw9+AX8BfgJAIANFDQAgACkDMCEEIAApAzghBSAAKQMgIQYgACkDKCEHIAApAxAhCCAAKQMYIQkgACkDACEKIAApAwghCwNAIAUgAUEwaikDACIMfCACQThqKQMAIAFBOGopAwAiDYUiBUIgiCAFQv////8Pg358IQUgByABQSBqKQMAIg58IAJBKGopAwAgAUEoaikDACIPhSIHQiCIIAdC/////w+DfnwhByAJIAFBEGopAwAiEHwgAkEYaikDACABQRhqKQMAIhGFIglCIIggCUL/////D4N+fCEJIAsgASkDACISfCACQQhqIhMpAwAgAUEIaikDACIUhSILQiCIIAtC/////w+DfnwhCyACQTBqKQMAIAyFIgxCIIggDEL/////D4N+IAR8IA18IQQgAkEgaikDACAOhSIMQiCIIAxC/////w+DfiAGfCAPfCEGIAJBEGopAwAgEIUiDEIgiCAMQv////8Pg34gCHwgEXwhCCACKQMAIBKFIgxCIIggDEL/////D4N+IAp8IBR8IQogAUHAAGohASATIQIgA0F/aiIDDQALIAAgCTcDGCAAIAo3AwAgACALNwMIIAAgBzcDKCAAIAg3AxAgACAFNwM4IAAgBjcDICAAIAQ3AzALC94CAgF/AX4CQCAEIAIgASgCACIHayICSQ0AIAAgAyAFIAdBA3RqIAIQASAAIAUgBmoiBykDACAAKQMAIghCL4iFIAiFQrHz3fEJfjcDACAAIAcpAwggACkDCCIIQi+IhSAIhUKx893xCX43AwggACAHKQMQIAApAxAiCEIviIUgCIVCsfPd8Ql+NwMQIAAgBykDGCAAKQMYIghCL4iFIAiFQrHz3fEJfjcDGCAAIAcpAyAgACkDICIIQi+IhSAIhUKx893xCX43AyAgACAHKQMoIAApAygiCEIviIUgCIVCsfPd8Ql+NwMoIAAgBykDMCAAKQMwIghCL4iFIAiFQrHz3fEJfjcDMCAAIAcpAzggACkDOCIIQi+IhSAIhUKx893xCX43AzggACADIAJBBnRqIAUgBCACayIHEAEgASAHNgIADwsgACADIAUgB0EDdGogBBABIAEgByAEajYCAAvtAwEFfiABKQM4IAApAziFIgNC/////w+DIgQgASkDMCAAKQMwhSIFQiCIIgZ+IgdC/////w+DIANCIIgiAyAFQv////8PgyIFfnwgBCAFfiIEQiCIfCIFQiCGIARC/////w+DhCAHQiCIIAMgBn58IAVCIIh8hSABKQMoIAApAyiFIgNC/////w+DIgQgASkDICAAKQMghSIFQiCIIgZ+IgdC/////w+DIANCIIgiAyAFQv////8PgyIFfnwgBCAFfiIEQiCIfCIFQiCGIARC/////w+DhCAHQiCIIAMgBn58IAVCIIh8hSABKQMYIAApAxiFIgNC/////w+DIgQgASkDECAAKQMQhSIFQiCIIgZ+IgdC/////w+DIANCIIgiAyAFQv////8PgyIFfnwgBCAFfiIEQiCIfCIFQiCGIARC/////w+DhCAHQiCIIAMgBn58IAVCIIh8hSABKQMIIAApAwiFIgNC/////w+DIgQgASkDACAAKQMAhSIFQiCIIgZ+IgdC/////w+DIANCIIgiAyAFQv////8PgyIFfnwgBCAFfiIEQiCIfCIFQiCGIARC/////w+DhCAHQiCIIAMgBn58IAVCIIh8hSACfHx8fCICQiWIIAKFQvnz3fGZ8pmrFn4iAkIgiCAChQu6CAIFfgN/AkAgAUEJSQ0AIAAgAUH4iwFqKQMAIgQgAikDOCACKQMwhSADfIUiBUL/////D4NC95Svrwh+IAVCgICAgHCDfEEAKQOAjAEgAikDKCACKQMghSADfYUgBIUiA0IgiCIEQrHz3fEJfnwgBEKHla+vCH4iBEIgiHwgBEL/////D4MgA0L/////D4MiA0Kx893xCX58IANCh5Wvrwh+IgRCIIh8IgVCIIh8IgNCOIYgA0KA/gODQiiGhCADQoCA/AeDQhiGIANCgICA+A+DQgiGhIQgA0IIiEKAgID4D4MgA0IYiEKAgPwHg4QgA0IoiEKA/gODIANCOIiEhIQgBEL/////D4MgAUF/aq1CNoaEIAVCIIZ8hSIEQiCIIgVCz9bTvgJ+IgZC/////w+DIARC/////w+DIgRCvdzKlQx+fCAEQs/W074CfiIEQiCIfCIHQiCGIghCJYggCCAEQv////8Pg4SFQvnz3fGZ8pmrFn4iBEIgiCAEhTcDACAAIAVCvdzKlQx+IANCz9bTvtLHq9lCfnwgBkIgiHwgB0IgiHwiA0IliCADhUL5893xmfKZqxZ+IgNCIIggA4U3AwgPCwJAIAFBBEkNACAAIAIpAxggAikDEIUgA6ciAkEYdCACQYD+A3FBCHRyIAJBCHZBgP4DcSACQRh2cnKtQiCGIAOFfCABQfyLAWo1AgBCIIZBADUCgIwBhIUiA0IgiCIEIAFBAnRBh5Wvr3hqrSIFfiIGQiCIIARCsfPd8Ql+fCAGQv////8PgyADQv////8PgyIDQrHz3fEJfnwgAyAFfiIDQiCIfCIEQiCIfCAEQiCGIANC/////w+DhCIEQgGGfCIDQiWIIAOFQvnz3fGZ8pmrFn4iBUIgiCAFhTcDCCAAIANCA4ggBIUiA0IjiCADhUKlvuP00YyH2Z9/fiIDQhyIIAOFNwMADwsCQCABRQ0AIAAgAigCBCACKAIAc60gA3wiBEIhiEEALQCAjAFBEHQgAUEIdHIiCSABQQF2QYCMAWotAABBGHRyIgogAUH/iwFqLQAAIgFyIguthSAEhULP1tO+0ser2UJ+IgRCHYggBIVC+fPd8Zn2masWfiIEQiCIIASFNwMAIAAgAigCDCACKAIIc60gA30iA0IhiCABQRh0IAtBgP4DcUEIdHIgCUEIdkGA/gNxIApBGHZyckENd62FIAOFQs/W077Sx6vZQn4iA0IdiCADhUL5893xmfaZqxZ+IgNCIIggA4U3AwgPCyAAIAIpA1AgAikDWIUgA4UiBEIhiCAEhULP1tO+0ser2UJ+IgRCHYggBIVC+fPd8Zn2masWfiIEQiCIIASFNwMIIAAgAikDQCACKQNIhSADhSIDQiGIIAOFQs/W077Sx6vZQn4iA0IdiCADhUL5893xmfaZqxZ+IgNCIIggA4U3AwALwwoBCn4gAa0iBEKHla+vmLbem55/fiEFAkACQCABQSFPDQBCACEGDAELQgAhBwJAIAFBwQBJDQBCACEHAkAgAUHhAEkNACACQfgAaikDACADfSABQciLAWopAwAiCIUiB0L/////D4MiCSACKQNwIAN8IAFBwIsBaikDACIKhSILQiCIIgx+Ig1CIIggB0IgiCIHIAx+fCANQv////8PgyAHIAtC/////w+DIgt+fCAJIAt+IgdCIIh8IglCIIh8QQApA7iMASILQQApA7CMASIMfIUgCUIghiAHQv////8Pg4SFIQcgAkHoAGopAwAgA30gC4UiCUL/////D4MiCyACKQNgIAN8IAyFIgxCIIgiDX4iBkL/////D4MgCUIgiCIJIAxC/////w+DIgx+fCALIAx+IgtCIIh8IgxCIIYgC0L/////D4OEIAZCIIggCSANfnwgDEIgiHyFIAV8IAggCnyFIQULIAJB2ABqKQMAIAN9IAFB2IsBaikDACIIhSIJQv////8PgyIKIAIpA1AgA3wgAUHQiwFqKQMAIguFIgxCIIgiDX4iBkL/////D4MgCUIgiCIJIAxC/////w+DIgx+fCAKIAx+IgpCIIh8IgxCIIYgCkL/////D4OEIAZCIIggCSANfnwgDEIgiHyFIAd8QQApA6iMASIJQQApA6CMASIKfIUhByACQcgAaikDACADfSAJhSIJQv////8PgyIMIAIpA0AgA3wgCoUiCkIgiCINfiIGQv////8PgyAJQiCIIgkgCkL/////D4MiCn58IAwgCn4iCkIgiHwiDEIghiAKQv////8Pg4QgBkIgiCAJIA1+fCAMQiCIfIUgBXwgCCALfIUhBQsgAkE4aikDACADfSABQeiLAWopAwAiCIUiCUL/////D4MiCiACKQMwIAN8IAFB4IsBaikDACILhSIMQiCIIg1+IgZC/////w+DIAlCIIgiCSAMQv////8PgyIMfnwgCiAMfiIKQiCIfCIMQiCGIApC/////w+DhCAGQiCIIAkgDX58IAxCIIh8hSAHfEEAKQOYjAEiB0EAKQOQjAEiCXyFIQYgAkEoaikDACADfSAHhSIHQv////8PgyIKIAIpAyAgA3wgCYUiCUIgiCIMfiINQv////8PgyAHQiCIIgcgCUL/////D4MiCX58IAogCX4iCUIgiHwiCkIghiAJQv////8Pg4QgDUIgiCAHIAx+fCAKQiCIfIUgBXwgCCALfIUhBQsgACACQRhqKQMAIAN9IAFB+IsBaikDACIHhSIIQv////8PgyIJIAIpAxAgA3wgAUHwiwFqKQMAIgqFIgtCIIgiDH4iDUL/////D4MgCEIgiCIIIAtC/////w+DIgt+fCAJIAt+IglCIIh8IgtCIIYgCUL/////D4OEIA1CIIggCCAMfnwgC0IgiHyFIAZ8QQApA4iMASIIQQApA4CMASIJfIUiCyACQQhqKQMAIAN9IAiFIghC/////w+DIgwgAikDACADfCAJhSIJQiCIIg1+IgZC/////w+DIAhCIIgiCCAJQv////8PgyIJfnwgDCAJfiIJQiCIfCIMQiCGIAlC/////w+DhCAGQiCIIAggDX58IAxCIIh8hSAFfCAHIAp8hSIFfCIHQiWIIAeFQvnz3fGZ8pmrFn4iB0IgiCAHhTcDACAAQgAgBUKHla+vmLbem55/fiAEIAN9Qs/W077Sx6vZQn58IAtC49zKlfzO8vWFf358IgNCJYggA4VC+fPd8ZnymasWfiIDQiCIIAOFfTcDCAuhDwMBfxR+An9BACEEIAJB+ABqKQMAIAN9QQApA/iMASIFhSIGQv////8PgyIHIAIpA3AgA3xBACkD8IwBIgiFIglCIIgiCn4iC0L/////D4MgBkIgiCIGIAlC/////w+DIgl+fCAHIAl+IgdCIIh8IglCIIYgB0L/////D4OEIAtCIIggBiAKfnwgCUIgiHyFIAJB2ABqKQMAIAN9QQApA9iMASIHhSIGQv////8PgyIJIAIpA1AgA3xBACkD0IwBIgqFIgtCIIgiDH4iDUL/////D4MgBkIgiCIGIAtC/////w+DIgt+fCAJIAt+IglCIIh8IgtCIIYgCUL/////D4OEIA1CIIggBiAMfnwgC0IgiHyFIAJBOGopAwAgA31BACkDuIwBIgmFIgZC/////w+DIgsgAikDMCADfEEAKQOwjAEiDIUiDUIgiCIOfiIPQv////8PgyAGQiCIIgYgDUL/////D4MiDX58IAsgDX4iC0IgiHwiDUIghiALQv////8Pg4QgD0IgiCAGIA5+fCANQiCIfIUgAkEYaikDACADfUEAKQOYjAEiC4UiBkL/////D4MiDSACKQMQIAN8QQApA5CMASIOhSIPQiCIIhB+IhFC/////w+DIAZCIIgiBiAPQv////8PgyIPfnwgDSAPfiINQiCIfCIPQiCGIA1C/////w+DhCARQiCIIAYgEH58IA9CIIh8hUEAKQOIjAEiDUEAKQOAjAEiD3yFfEEAKQOojAEiEEEAKQOgjAEiEXyFfEEAKQPIjAEiEkEAKQPAjAEiE3yFfEEAKQPojAEiFEEAKQPgjAEiFXyFIgZCJYggBoVC+fPd8ZnymasWfiIGQiCIIAaFIQYgAkHoAGopAwAgA30gFIUiFEL/////D4MiFiACKQNgIAN8IBWFIhVCIIgiF34iGEL/////D4MgFEIgiCIUIBVC/////w+DIhV+fCAWIBV+IhVCIIh8IhZCIIYgFUL/////D4OEIBhCIIggFCAXfnwgFkIgiHyFIAJByABqKQMAIAN9IBKFIhJC/////w+DIhQgAikDQCADfCAThSITQiCIIhV+IhZC/////w+DIBJCIIgiEiATQv////8PgyITfnwgFCATfiITQiCIfCIUQiCGIBNC/////w+DhCAWQiCIIBIgFX58IBRCIIh8hSACQShqKQMAIAN9IBCFIhBC/////w+DIhIgAikDICADfCARhSIRQiCIIhN+IhRC/////w+DIBBCIIgiECARQv////8PgyIRfnwgEiARfiIRQiCIfCISQiCGIBFC/////w+DhCAUQiCIIBAgE358IBJCIIh8hSACQQhqKQMAIAN9IA2FIg1C/////w+DIhAgAikDACADfCAPhSIPQiCIIhF+IhJC/////w+DIA1CIIgiDSAPQv////8PgyIPfnwgECAPfiIPQiCIfCIQQiCGIA9C/////w+DhCASQiCIIA0gEX58IBBCIIh8hSABrSIPQoeVr6+Ytt6bnn9+fCALIA58hXwgCSAMfIV8IAcgCnyFfCAFIAh8hSIFQiWIIAWFQvnz3fGZ8pmrFn4iBUIgiCAFhSEFAkAgAUGgAUgNACABQQV2QXxqIRkDQCACIARqIhpBG2opAwAgA30gBEGYjQFqKQMAIgeFIghC/////w+DIgkgGkETaikDACADfCAEQZCNAWopAwAiCoUiC0IgiCIMfiINQv////8PgyAIQiCIIgggC0L/////D4MiC358IAkgC34iCUIgiHwiC0IghiAJQv////8Pg4QgDUIgiCAIIAx+fCALQiCIfIUgBnwgBEGIjQFqKQMAIgggBEGAjQFqKQMAIgl8hSEGIBpBC2opAwAgA30gCIUiCEL/////D4MiCyAaQQNqKQMAIAN8IAmFIglCIIgiDH4iDUL/////D4MgCEIgiCIIIAlC/////w+DIgl+fCALIAl+IglCIIh8IgtCIIYgCUL/////D4OEIA1CIIggCCAMfnwgC0IgiHyFIAV8IAcgCnyFIQUgBEEgaiEEIBlBf2oiGQ0ACwsgACACQf8AaikDACADfCABQeiLAWopAwAiB4UiCEL/////D4MiCSACKQN3IAN9IAFB4IsBaikDACIKhSILQiCIIgx+Ig1C/////w+DIAhCIIgiCCALQv////8PgyILfnwgCSALfiIJQiCIfCILQiCGIAlC/////w+DhCANQiCIIAggDH58IAtCIIh8hSAGfCABQfiLAWopAwAiBiABQfCLAWopAwAiCHyFIgkgAkHvAGopAwAgA3wgBoUiBkL/////D4MiCyACKQNnIAN9IAiFIghCIIgiDH4iDUL/////D4MgBkIgiCIGIAhC/////w+DIgh+fCALIAh+IghCIIh8IgtCIIYgCEL/////D4OEIA1CIIggBiAMfnwgC0IgiHyFIAV8IAcgCnyFIgZ8IgVCJYggBYVC+fPd8ZnymasWfiIFQiCIIAWFNwMAIABCACAGQoeVr6+Ytt6bnn9+IA8gA31Cz9bTvtLHq9lCfnwgCULj3MqV/M7y9YV/fnwiA0IliCADhUL5893xmfKZqxZ+IgNCIIggA4V9NwMIC98FAgF+AX8CQAJAQQApA4AKIgBQRQ0AQYAIIQFCACEADAELAkBBACkDoI4BIABSDQBBACEBDAELQQAhAUEAQq+v79e895Kg/gAgAH03A/iLAUEAIABCxZbr+djShYIofDcD8IsBQQBCj/Hjja2P9JhOIAB9NwPoiwFBACAAQqus+MXV79HQfHw3A+CLAUEAQtOt1LKShbW0nn8gAH03A9iLAUEAIABCl5r0jvWWvO3JAHw3A9CLAUEAQsWDgv2v/8SxayAAfTcDyIsBQQAgAELqi7OdyOb09UN8NwPAiwFBAELIv/rLnJveueQAIAB9NwO4iwFBACAAQoqjgd/Ume2sMXw3A7CLAUEAQvm57738+MKnHSAAfTcDqIsBQQAgAEKo9dv7s5ynmj98NwOgiwFBAEK4sry3lNW31lggAH03A5iLAUEAIABC8cihuqm0w/zOAHw3A5CLAUEAQoihl9u445SXo38gAH03A4iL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AkHAAGogDGohC0GAjAEhAAJAAkACQCAHQQhJDQACQCAHQThqQQN2QQFqQQdxIg0NAAwCCyANQQN0IQ5BgIwBIQADQCALIAApAwA3AwAgC0EIaiELIABBCGohACANQX9qIg0NAAsgByAOayEHCyAHRQ0BAkACQCAHQQdxIg4NACAHIQ0MAQsgB0F4cSENA0AgCyAALQAAOgAAIAtBAWohCyAAQQFqIQAgDkF/aiIODQALCyAHQQhJDQELA0AgCyAAKQAANwAAIAtBCGohCyAAQQhqIQAgDUF4aiINDQALCyACIAIpAwggAikDQCIIfCADQQAoApyOAWoiACkDASACKQNIIgmFIgpCIIggCkL/////D4N+fDcDCCACIAIpAxggAikDUCIKfCAAKQMRIAIpA1giEIUiEUIgiCARQv////8Pg358NwMYIAIgECAKIAApAwmFIgpCIIggCkL/////D4N+IAIpAxB8fDcDECACIAkgCCAAQXlqKQMAhSIIQiCIIAhC/////w+DfiACKQMAfHw3AwAgACkDGSEIIAIpAyAhCSACIAIpAyggAikDYCIKfCAAKQMhIAIpA2giEIUiEUIgiCARQv////8Pg358NwMoIAIgECAJIAggCoUiCEIgiCAIQv////8Pg358fDcDICACIAYgAikDcCIIfCAAKQMxIAIpA3giBoUiCUIgiCAJQv////8Pg358NwM4IAIgBiAIIAApAymFIghCIIggCEL/////D4N+IAV8fDcDMAsgAiACIANBC2ogBEKHla+vmLbem55/fhADNwNAIAIgAiADQQAoApyOAWpBdWogBELP1tO+0ser2UJ+Qn+FEAM3A0gMAQsgBKchAAJAQQApA6COASIEUA0AAkAgAEEQSw0AIAJBwABqIABBgAggBBAEDAILAkAgAEGAAUsNACACQcAAaiAAQYAIIAQQBQwCCyACQcAAaiAAQYAIIAQQBgwBCwJAIABBEEsNACACQcAAaiAAIANCABAEDAELAkAgAEGAAUsNACACQcAAaiAAIANCABAFDAELIAJBwABqIAAgA0IAEAYLQQAgAikDcDcDuApBACACKQNgNwOoCkEAIAIpA1A3A5gKQQAgAkH4AGopAwA3A8AKQQAgAkHoAGopAwA3A7AKQQAgAkHYAGopAwA3A6AKQQAgAikDSCIEQjiGIARCgP4Dg0IohoQgBEKAgPwHg0IYhiAEQoCAgPgPg0IIhoSEIARCCIhCgICA+A+DIARCGIhCgID8B4OEIARCKIhCgP4DgyAEQjiIhISEIgQ3A4AKQQAgBDcDkApBACACKQNAIgRCOIYgBEKA/gODQiiGhCAEQoCA/AeDQhiGIARCgICA+A+DQgiGhIQgBEIIiEKAgID4D4MgBEIYiEKAgPwHg4QgBEIoiEKA/gODIARCOIiEhIQ3A4gKIAEkAAsGAEGAigELAgALC8wBAQBBgAgLxAG4/mw5I6RLvnwBgSz3Ia0c3tRt6YOQl9tyQKSkt7NnH8t55k7MwOV4glrQfcz/ciG4CEZ090MkjuA1kOaBOiZMPChSu5HDAMuI0GWLG1Muo3FkSJeiDflOOBnvRqnerNio+nY/45w0P/ncu8fHC08dilHgS820WTHIn37J2XhzZOrFrIM00+vDxYGg//oTY+sXDd1Rt/DaSdMWVSYp1GieKxa+WH1HofyP+LjRetAxzkXLOo+VFgQor9f7yrtLQH5AAgAA";
  var hash$5 = "b9ab74e2";
  var wasmJson$5 = {
  	name: name$5,
  	data: data$5,
  	hash: hash$5
  };

  const mutex$3 = new Mutex();
  let wasmCache$3 = null;
  const seedBuffer = new Uint8Array(8);
  function validateSeed(seed) {
      if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
          return new Error("Seed must be given as two valid 32-bit long unsigned integers (lo + high).");
      }
      return null;
  }
  function writeSeed(arr, low, high) {
      // write in little-endian format
      const buffer = new DataView(arr);
      buffer.setUint32(0, low, true);
      buffer.setUint32(4, high, true);
  }
  /**
   * Calculates xxHash128 hash
   * @param data Input data (string, Buffer or TypedArray)
   * @param seedLow Lower 32 bits of the number used to
   *  initialize the internal state of the algorithm (defaults to 0)
   * @param seedHigh Higher 32 bits of the number used to
   *  initialize the internal state of the algorithm (defaults to 0)
   * @returns Computed hash as a hexadecimal string
   */
  function xxhash128(data, seedLow = 0, seedHigh = 0) {
      if (validateSeed(seedLow)) {
          return Promise.reject(validateSeed(seedLow));
      }
      if (validateSeed(seedHigh)) {
          return Promise.reject(validateSeed(seedHigh));
      }
      if (wasmCache$3 === null) {
          return lockedCreate(mutex$3, wasmJson$5, 16).then((wasm) => {
              wasmCache$3 = wasm;
              writeSeed(seedBuffer.buffer, seedLow, seedHigh);
              wasmCache$3.writeMemory(seedBuffer);
              return wasmCache$3.calculate(data);
          });
      }
      try {
          writeSeed(seedBuffer.buffer, seedLow, seedHigh);
          wasmCache$3.writeMemory(seedBuffer);
          const hash = wasmCache$3.calculate(data);
          return Promise.resolve(hash);
      }
      catch (err) {
          return Promise.reject(err);
      }
  }
  /**
   * Creates a new xxHash128 hash instance
   * @param seedLow Lower 32 bits of the number used to
   *  initialize the internal state of the algorithm (defaults to 0)
   * @param seedHigh Higher 32 bits of the number used to
   *  initialize the internal state of the algorithm (defaults to 0)
   */
  function createXXHash128(seedLow = 0, seedHigh = 0) {
      if (validateSeed(seedLow)) {
          return Promise.reject(validateSeed(seedLow));
      }
      if (validateSeed(seedHigh)) {
          return Promise.reject(validateSeed(seedHigh));
      }
      return WASMInterface(wasmJson$5, 16).then((wasm) => {
          const instanceBuffer = new Uint8Array(8);
          writeSeed(instanceBuffer.buffer, seedLow, seedHigh);
          wasm.writeMemory(instanceBuffer);
          wasm.init();
          const obj = {
              init: () => {
                  wasm.writeMemory(instanceBuffer);
                  wasm.init();
                  return obj;
              },
              update: (data) => {
                  wasm.update(data);
                  return obj;
              },
              // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
              digest: (outputType) => wasm.digest(outputType),
              save: () => wasm.save(),
              load: (data) => {
                  wasm.load(data);
                  return obj;
              },
              blockSize: 512,
              digestSize: 16,
          };
          return obj;
      });
  }

  var name$4 = "ripemd160";
  var data$4 = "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";
  var hash$4 = "6abbce74";
  var wasmJson$4 = {
  	name: name$4,
  	data: data$4,
  	hash: hash$4
  };

  const mutex$2 = new Mutex();
  let wasmCache$2 = null;
  /**
   * Calculates RIPEMD-160 hash
   * @param data Input data (string, Buffer or TypedArray)
   * @returns Computed hash as a hexadecimal string
   */
  function ripemd160(data) {
      if (wasmCache$2 === null) {
          return lockedCreate(mutex$2, wasmJson$4, 20).then((wasm) => {
              wasmCache$2 = wasm;
              return wasmCache$2.calculate(data);
          });
      }
      try {
          const hash = wasmCache$2.calculate(data);
          return Promise.resolve(hash);
      }
      catch (err) {
          return Promise.reject(err);
      }
  }
  /**
   * Creates a new RIPEMD-160 hash instance
   */
  function createRIPEMD160() {
      return WASMInterface(wasmJson$4, 20).then((wasm) => {
          wasm.init();
          const obj = {
              init: () => {
                  wasm.init();
                  return obj;
              },
              update: (data) => {
                  wasm.update(data);
                  return obj;
              },
              // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
              digest: (outputType) => wasm.digest(outputType),
              save: () => wasm.save(),
              load: (data) => {
                  wasm.load(data);
                  return obj;
              },
              blockSize: 64,
              digestSize: 20,
          };
          return obj;
      });
  }

  function calculateKeyBuffer(hasher, key) {
      const { blockSize } = hasher;
      const buf = getUInt8Buffer(key);
      if (buf.length > blockSize) {
          hasher.update(buf);
          const uintArr = hasher.digest("binary");
          hasher.init();
          return uintArr;
      }
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.length);
  }
  function calculateHmac(hasher, key) {
      hasher.init();
      const { blockSize } = hasher;
      const keyBuf = calculateKeyBuffer(hasher, key);
      const keyBuffer = new Uint8Array(blockSize);
      keyBuffer.set(keyBuf);
      const opad = new Uint8Array(blockSize);
      for (let i = 0; i < blockSize; i++) {
          const v = keyBuffer[i];
          opad[i] = v ^ 0x5c;
          keyBuffer[i] = v ^ 0x36;
      }
      hasher.update(keyBuffer);
      const obj = {
          init: () => {
              hasher.init();
              hasher.update(keyBuffer);
              return obj;
          },
          update: (data) => {
              hasher.update(data);
              return obj;
          },
          digest: ((outputType) => {
              const uintArr = hasher.digest("binary");
              hasher.init();
              hasher.update(opad);
              hasher.update(uintArr);
              return hasher.digest(outputType);
              // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
          }),
          save: () => {
              throw new Error("save() not supported");
          },
          load: () => {
              throw new Error("load() not supported");
          },
          blockSize: hasher.blockSize,
          digestSize: hasher.digestSize,
      };
      return obj;
  }
  /**
   * Calculates HMAC hash
   * @param hash Hash algorithm to use. It has to be the return value of a function like createSHA1()
   * @param key Key (string, Buffer or TypedArray)
   */
  function createHMAC(hash, key) {
      if (!hash || !hash.then) {
          throw new Error('Invalid hash function is provided! Usage: createHMAC(createMD5(), "key").');
      }
      return hash.then((hasher) => calculateHmac(hasher, key));
  }

  function calculatePBKDF2(digest, salt, iterations, hashLength, outputType) {
      return __awaiter(this, void 0, void 0, function* () {
          const DK = new Uint8Array(hashLength);
          const block1 = new Uint8Array(salt.length + 4);
          const block1View = new DataView(block1.buffer);
          const saltBuffer = getUInt8Buffer(salt);
          const saltUIntBuffer = new Uint8Array(saltBuffer.buffer, saltBuffer.byteOffset, saltBuffer.length);
          block1.set(saltUIntBuffer);
          let destPos = 0;
          const hLen = digest.digestSize;
          const l = Math.ceil(hashLength / hLen);
          let T = null;
          let U = null;
          for (let i = 1; i <= l; i++) {
              block1View.setUint32(salt.length, i);
              digest.init();
              digest.update(block1);
              T = digest.digest("binary");
              U = T.slice();
              for (let j = 1; j < iterations; j++) {
                  digest.init();
                  digest.update(U);
                  U = digest.digest("binary");
                  for (let k = 0; k < hLen; k++) {
                      T[k] ^= U[k];
                  }
              }
              DK.set(T.subarray(0, hashLength - destPos), destPos);
              destPos += hLen;
          }
          if (outputType === "binary") {
              return DK;
          }
          const digestChars = new Uint8Array(hashLength * 2);
          return getDigestHex(digestChars, DK, hashLength);
      });
  }
  const validateOptions$2 = (options) => {
      if (!options || typeof options !== "object") {
          throw new Error("Invalid options parameter. It requires an object.");
      }
      if (!options.hashFunction || !options.hashFunction.then) {
          throw new Error('Invalid hash function is provided! Usage: pbkdf2("password", "salt", 1000, 32, createSHA1()).');
      }
      if (!Number.isInteger(options.iterations) || options.iterations < 1) {
          throw new Error("Iterations should be a positive number");
      }
      if (!Number.isInteger(options.hashLength) || options.hashLength < 1) {
          throw new Error("Hash length should be a positive number");
      }
      if (options.outputType === undefined) {
          options.outputType = "hex";
      }
      if (!["hex", "binary"].includes(options.outputType)) {
          throw new Error(`Insupported output type ${options.outputType}. Valid values: ['hex', 'binary']`);
      }
  };
  /**
   * Generates a new PBKDF2 hash for the supplied password
   */
  function pbkdf2(options) {
      return __awaiter(this, void 0, void 0, function* () {
          validateOptions$2(options);
          const hmac = yield createHMAC(options.hashFunction, options.password);
          return calculatePBKDF2(hmac, options.salt, options.iterations, options.hashLength, options.outputType);
      });
  }

  var name$3 = "scrypt";
  var data$3 = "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cyICajYCOCAAIAAoAjwgAiAKakESdyAGc2o2AjwLvxIDFX8Bfg5/AkAgAkUNACAAQQd0IgNBQGoiBEEAKAKACCIFIAMgAmwiBmogAyABbGoiByADaiIIaiEJIAAgAkEHdCIKIAFBB3RqIgtsIQwgACALQYABamwhDSAAQQV0IgtBASALQQFLGyILQWBxIQ4gC0EBcSEPIAdBeGohECAHQXBqIREgB0FoaiESIAdBYGohEyAHQVhqIRQgB0FQaiEVIAdBSGohFiAHQUBqIRcgAa1Cf3whGCAEIAdqIRkgByAAQQh0IhpqIRsgACAKQYABamwhHCALQQRJIR1BACEeQQAhHwNAQQAoAoAIIiAgAyAfbGohIQJAIABFDQBBACEiAkAgHQ0AICAgHmohI0EAIQtBACEiA0AgByALaiIEICMgC2oiJCgCADYCACAEQQRqICRBBGooAgA2AgAgBEEIaiAkQQhqKAIANgIAIARBDGogJEEMaigCADYCACALQRBqIQsgDiAiQQRqIiJHDQALCyAPRQ0AIAcgIkECdCILaiAhIAtqKAIANgIACwJAIAFFDQBBACElIBwhIyAGISYDQCAFISQgACEiAkACQCAADQAgGyAXKQMANwMAIBsgFikDADcDCCAbIBUpAwA3AxAgGyAUKQMANwMYIBsgEykDADcDICAbIBIpAwA3AyggGyARKQMANwMwIBsgECkDADcDOAwBCwNAICQgJmoiCyAkIAxqIgQpAwA3AwAgC0EIaiAEQQhqKQMANwMAIAtBEGogBEEQaikDADcDACALQRhqIARBGGopAwA3AwAgC0EgaiAEQSBqKQMANwMAIAtBKGogBEEoaikDADcDACALQTBqIARBMGopAwA3AwAgC0E4aiAEQThqKQMANwMAIAtBwABqIARBwABqKQMANwMAIAtByABqIARByABqKQMANwMAIAtB0ABqIARB0ABqKQMANwMAIAtB2ABqIARB2ABqKQMANwMAIAtB4ABqIARB4ABqKQMANwMAIAtB6ABqIARB6ABqKQMANwMAIAtB8ABqIARB8ABqKQMANwMAIAtB+ABqIARB+ABqKQMANwMAICRBgAFqISQgIkF/aiIiDQALIAcgCCAbIAAQAiAFISQgACEiA0AgJCAjaiILICQgDWoiBCkDADcDACALQQhqIARBCGopAwA3AwAgC0EQaiAEQRBqKQMANwMAIAtBGGogBEEYaikDADcDACALQSBqIARBIGopAwA3AwAgC0EoaiAEQShqKQMANwMAIAtBMGogBEEwaikDADcDACALQThqIARBOGopAwA3AwAgC0HAAGogBEHAAGopAwA3AwAgC0HIAGogBEHIAGopAwA3AwAgC0HQAGogBEHQAGopAwA3AwAgC0HYAGogBEHYAGopAwA3AwAgC0HgAGogBEHgAGopAwA3AwAgC0HoAGogBEHoAGopAwA3AwAgC0HwAGogBEHwAGopAwA3AwAgC0H4AGogBEH4AGopAwA3AwAgJEGAAWohJCAiQX9qIiINAAsLIAggByAbIAAQAiAjIBpqISMgJiAaaiEmICVBAmoiJSABSQ0AC0EAISUDQAJAAkAgAA0AIBsgFykDADcDACAbIBYpAwA3AwggGyAVKQMANwMQIBsgFCkDADcDGCAbIBMpAwA3AyAgGyASKQMANwMoIBsgESkDADcDMCAbIBApAwA3AzgMAQsgACAKIBkpAgAgGIOnQQd0amwhJiAFISQgACEiA0AgJCAMaiILIAspAwAgJCAmaiIEKQMAhTcDACALQQhqIiMgIykDACAEQQhqKQMAhTcDACALQRBqIiMgIykDACAEQRBqKQMAhTcDACALQRhqIiMgIykDACAEQRhqKQMAhTcDACALQSBqIiMgIykDACAEQSBqKQMAhTcDACALQShqIiMgIykDACAEQShqKQMAhTcDACALQTBqIiMgIykDACAEQTBqKQMAhTcDACALQThqIiMgIykDACAEQThqKQMAhTcDACALQcAAaiIjICMpAwAgBEHAAGopAwCFNwMAIAtByABqIiMgIykDACAEQcgAaikDAIU3AwAgC0HQAGoiIyAjKQMAIARB0ABqKQMAhTcDACALQdgAaiIjICMpAwAgBEHYAGopAwCFNwMAIAtB4ABqIiMgIykDACAEQeAAaikDAIU3AwAgC0HoAGoiIyAjKQMAIARB6ABqKQMAhTcDACALQfAAaiIjICMpAwAgBEHwAGopAwCFNwMAIAtB+ABqIgsgCykDACAEQfgAaikDAIU3AwAgJEGAAWohJCAiQX9qIiINAAsgByAIIBsgABACIAAgCiAJKQIAIBiDp0EHdGpsISYgBSEkIAAhIgNAICQgDWoiCyALKQMAICQgJmoiBCkDAIU3AwAgC0EIaiIjICMpAwAgBEEIaikDAIU3AwAgC0EQaiIjICMpAwAgBEEQaikDAIU3AwAgC0EYaiIjICMpAwAgBEEYaikDAIU3AwAgC0EgaiIjICMpAwAgBEEgaikDAIU3AwAgC0EoaiIjICMpAwAgBEEoaikDAIU3AwAgC0EwaiIjICMpAwAgBEEwaikDAIU3AwAgC0E4aiIjICMpAwAgBEE4aikDAIU3AwAgC0HAAGoiIyAjKQMAIARBwABqKQMAhTcDACALQcgAaiIjICMpAwAgBEHIAGopAwCFNwMAIAtB0ABqIiMgIykDACAEQdAAaikDAIU3AwAgC0HYAGoiIyAjKQMAIARB2ABqKQMAhTcDACALQeAAaiIjICMpAwAgBEHgAGopAwCFNwMAIAtB6ABqIiMgIykDACAEQegAaikDAIU3AwAgC0HwAGoiIyAjKQMAIARB8ABqKQMAhTcDACALQfgAaiILIAspAwAgBEH4AGopAwCFNwMAICRBgAFqISQgIkF/aiIiDQALCyAIIAcgGyAAEAIgJUECaiIlIAFJDQALCwJAIABFDQBBACEiAkAgHQ0AICAgHmohI0EAIQtBACEiA0AgIyALaiIEIAcgC2oiJCgCADYCACAEQQRqICRBBGooAgA2AgAgBEEIaiAkQQhqKAIANgIAIARBDGogJEEMaigCADYCACALQRBqIQsgDiAiQQRqIiJHDQALCyAPRQ0AICEgIkECdCILaiAHIAtqKAIANgIACyAeIANqIR4gH0EBaiIfIAJHDQALCws=";
  var hash$3 = "b32721f8";
  var wasmJson$3 = {
  	name: name$3,
  	data: data$3,
  	hash: hash$3
  };

  function scryptInternal(options) {
      return __awaiter(this, void 0, void 0, function* () {
          const { costFactor, blockSize, parallelism, hashLength } = options;
          const SHA256Hasher = createSHA256();
          const blockData = yield pbkdf2({
              password: options.password,
              salt: options.salt,
              iterations: 1,
              hashLength: 128 * blockSize * parallelism,
              hashFunction: SHA256Hasher,
              outputType: "binary",
          });
          const scryptInterface = yield WASMInterface(wasmJson$3, 0);
          // last block is for storing the temporary vectors
          const VSize = 128 * blockSize * costFactor;
          const XYSize = 256 * blockSize;
          scryptInterface.setMemorySize(blockData.length + VSize + XYSize);
          scryptInterface.writeMemory(blockData, 0);
          // mix blocks
          scryptInterface.getExports().scrypt(blockSize, costFactor, parallelism);
          const expensiveSalt = scryptInterface
              .getMemory()
              .subarray(0, 128 * blockSize * parallelism);
          const outputData = yield pbkdf2({
              password: options.password,
              salt: expensiveSalt,
              iterations: 1,
              hashLength,
              hashFunction: SHA256Hasher,
              outputType: "binary",
          });
          if (options.outputType === "hex") {
              const digestChars = new Uint8Array(hashLength * 2);
              return getDigestHex(digestChars, outputData, hashLength);
          }
          // return binary format
          return outputData;
      });
  }
  const isPowerOfTwo = (v) => v && !(v & (v - 1));
  const validateOptions$1 = (options) => {
      if (!options || typeof options !== "object") {
          throw new Error("Invalid options parameter. It requires an object.");
      }
      if (!Number.isInteger(options.blockSize) || options.blockSize < 1) {
          throw new Error("Block size should be a positive number");
      }
      if (!Number.isInteger(options.costFactor) ||
          options.costFactor < 2 ||
          !isPowerOfTwo(options.costFactor)) {
          throw new Error("Cost factor should be a power of 2, greater than 1");
      }
      if (!Number.isInteger(options.parallelism) || options.parallelism < 1) {
          throw new Error("Parallelism should be a positive number");
      }
      if (!Number.isInteger(options.hashLength) || options.hashLength < 1) {
          throw new Error("Hash length should be a positive number.");
      }
      if (options.outputType === undefined) {
          options.outputType = "hex";
      }
      if (!["hex", "binary"].includes(options.outputType)) {
          throw new Error(`Insupported output type ${options.outputType}. Valid values: ['hex', 'binary']`);
      }
  };
  /**
   * Calculates hash using the scrypt password-based key derivation function
   * @returns Computed hash as a hexadecimal string or as
   *          Uint8Array depending on the outputType option
   */
  function scrypt(options) {
      return __awaiter(this, void 0, void 0, function* () {
          validateOptions$1(options);
          return scryptInternal(options);
      });
  }

  var name$2 = "bcrypt";
  var data$2 = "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";
  var hash$2 = "8bd8822d";
  var wasmJson$2 = {
  	name: name$2,
  	data: data$2,
  	hash: hash$2
  };

  function bcryptInternal(options) {
      return __awaiter(this, void 0, void 0, function* () {
          const { costFactor, password, salt } = options;
          const bcryptInterface = yield WASMInterface(wasmJson$2, 0);
          bcryptInterface.writeMemory(getUInt8Buffer(salt), 0);
          const passwordBuffer = getUInt8Buffer(password);
          bcryptInterface.writeMemory(passwordBuffer, 16);
          const shouldEncode = options.outputType === "encoded" ? 1 : 0;
          bcryptInterface
              .getExports()
              .bcrypt(passwordBuffer.length, costFactor, shouldEncode);
          const memory = bcryptInterface.getMemory();
          if (options.outputType === "encoded") {
              return intArrayToString(memory, 60);
          }
          if (options.outputType === "hex") {
              const digestChars = new Uint8Array(24 * 2);
              return getDigestHex(digestChars, memory, 24);
          }
          // return binary format
          // the data is copied to allow GC of the original memory buffer
          return memory.slice(0, 24);
      });
  }
  const validateOptions = (options) => {
      if (!options || typeof options !== "object") {
          throw new Error("Invalid options parameter. It requires an object.");
      }
      if (!Number.isInteger(options.costFactor) ||
          options.costFactor < 4 ||
          options.costFactor > 31) {
          throw new Error("Cost factor should be a number between 4 and 31");
      }
      options.password = getUInt8Buffer(options.password);
      if (options.password.length < 1) {
          throw new Error("Password should be at least 1 byte long");
      }
      if (options.password.length > 72) {
          throw new Error("Password should be at most 72 bytes long");
      }
      options.salt = getUInt8Buffer(options.salt);
      if (options.salt.length !== 16) {
          throw new Error("Salt should be 16 bytes long");
      }
      if (options.outputType === undefined) {
          options.outputType = "encoded";
      }
      if (!["hex", "binary", "encoded"].includes(options.outputType)) {
          throw new Error(`Insupported output type ${options.outputType}. Valid values: ['hex', 'binary', 'encoded']`);
      }
  };
  /**
   * Calculates hash using the bcrypt password-hashing function
   * @returns Computed hash
   */
  function bcrypt(options) {
      return __awaiter(this, void 0, void 0, function* () {
          validateOptions(options);
          return bcryptInternal(options);
      });
  }
  const validateHashCharacters = (hash) => {
      if (!/^\$2[axyb]\$[0-3][0-9]\$[./A-Za-z0-9]{53}$/.test(hash)) {
          return false;
      }
      if (hash[4] === "0" && Number(hash[5]) < 4) {
          return false;
      }
      if (hash[4] === "3" && Number(hash[5]) > 1) {
          return false;
      }
      return true;
  };
  const validateVerifyOptions = (options) => {
      if (!options || typeof options !== "object") {
          throw new Error("Invalid options parameter. It requires an object.");
      }
      if (options.hash === undefined || typeof options.hash !== "string") {
          throw new Error("Hash should be specified");
      }
      if (options.hash.length !== 60) {
          throw new Error("Hash should be 60 bytes long");
      }
      if (!validateHashCharacters(options.hash)) {
          throw new Error("Invalid hash");
      }
      options.password = getUInt8Buffer(options.password);
      if (options.password.length < 1) {
          throw new Error("Password should be at least 1 byte long");
      }
      if (options.password.length > 72) {
          throw new Error("Password should be at most 72 bytes long");
      }
  };
  /**
   * Verifies password using bcrypt password-hashing function
   * @returns True if the encoded hash matches the password
   */
  function bcryptVerify(options) {
      return __awaiter(this, void 0, void 0, function* () {
          validateVerifyOptions(options);
          const { hash, password } = options;
          const bcryptInterface = yield WASMInterface(wasmJson$2, 0);
          bcryptInterface.writeMemory(getUInt8Buffer(hash), 0);
          const passwordBuffer = getUInt8Buffer(password);
          bcryptInterface.writeMemory(passwordBuffer, 60);
          return !!bcryptInterface.getExports().bcrypt_verify(passwordBuffer.length);
      });
  }

  var name$1 = "whirlpool";
  var data$1 = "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";
  var hash$1 = "8d8f6035";
  var wasmJson$1 = {
  	name: name$1,
  	data: data$1,
  	hash: hash$1
  };

  const mutex$1 = new Mutex();
  let wasmCache$1 = null;
  /**
   * Calculates Whirlpool hash
   * @param data Input data (string, Buffer or TypedArray)
   * @returns Computed hash as a hexadecimal string
   */
  function whirlpool(data) {
      if (wasmCache$1 === null) {
          return lockedCreate(mutex$1, wasmJson$1, 64).then((wasm) => {
              wasmCache$1 = wasm;
              return wasmCache$1.calculate(data);
          });
      }
      try {
          const hash = wasmCache$1.calculate(data);
          return Promise.resolve(hash);
      }
      catch (err) {
          return Promise.reject(err);
      }
  }
  /**
   * Creates a new Whirlpool hash instance
   */
  function createWhirlpool() {
      return WASMInterface(wasmJson$1, 64).then((wasm) => {
          wasm.init();
          const obj = {
              init: () => {
                  wasm.init();
                  return obj;
              },
              update: (data) => {
                  wasm.update(data);
                  return obj;
              },
              // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
              digest: (outputType) => wasm.digest(outputType),
              save: () => wasm.save(),
              load: (data) => {
                  wasm.load(data);
                  return obj;
              },
              blockSize: 64,
              digestSize: 64,
          };
          return obj;
      });
  }

  var name = "sm3";
  var data = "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";
  var hash = "b6fb4b8e";
  var wasmJson = {
  	name: name,
  	data: data,
  	hash: hash
  };

  const mutex = new Mutex();
  let wasmCache = null;
  /**
   * Calculates SM3 hash
   * @param data Input data (string, Buffer or TypedArray)
   * @returns Computed hash as a hexadecimal string
   */
  function sm3(data) {
      if (wasmCache === null) {
          return lockedCreate(mutex, wasmJson, 32).then((wasm) => {
              wasmCache = wasm;
              return wasmCache.calculate(data);
          });
      }
      try {
          const hash = wasmCache.calculate(data);
          return Promise.resolve(hash);
      }
      catch (err) {
          return Promise.reject(err);
      }
  }
  /**
   * Creates a new SM3 hash instance
   */
  function createSM3() {
      return WASMInterface(wasmJson, 32).then((wasm) => {
          wasm.init();
          const obj = {
              init: () => {
                  wasm.init();
                  return obj;
              },
              update: (data) => {
                  wasm.update(data);
                  return obj;
              },
              // biome-ignore lint/suspicious/noExplicitAny: Conflict with IHasher type
              digest: (outputType) => wasm.digest(outputType),
              save: () => wasm.save(),
              load: (data) => {
                  wasm.load(data);
                  return obj;
              },
              blockSize: 64,
              digestSize: 32,
          };
          return obj;
      });
  }

  return { argon2id };
})();

// core.js
const coreModule = (() => {
  const { EXTRA_FIELDS } = additionalFieldsModule;
  const { validateParents } = categoriesModule;
  const { argon2id } = hashWasmModule;

  const MAX_FILE = 16 * 1024 * 1024;
  const KDF = { name: 'argon2id', memory: 65536, time: 3, parallelism: 4 };
  const FIELDS = ['title', 'site', 'username', 'email', 'phone', 'password', 'second_password', 'old_passwords', 'note'];
  const passwordTitle = note => [...(note.split(/\r\n|[\r\n]/).find(line => line.trim())?.trim() || 'Пароль')].slice(0, 80).join('');
  const optionalFields = ['second_password', 'old_passwords'];
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const fail = () => { throw new Error('Неверный секрет или повреждённое хранилище.'); };
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const keys = (value, expected) => object(value) && Object.keys(value).sort().join('\0') === [...expected].sort().join('\0');
  const charLength = text => [...text].length;
  const text = value => typeof value === 'string' && value.isWellFormed();

  // Reject duplicate keys and unsafe integers before any KDF or model operation.
  function parseStrict(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_FILE) fail();
    let source;
    try { source = decoder.decode(bytes); } catch { fail(); }
    let i = 0;
    const space = () => { while (/[\t\n\r ]/.test(source[i] || 'x')) i++; };
    function string() {
      const start = i++;
      while (i < source.length) {
        const c = source[i++];
        if (c === '\\') { i++; continue; }
        if (c === '"') {
          try { const result = JSON.parse(source.slice(start, i)); if (!text(result)) fail(); return result; } catch { fail(); }
        }
      }
      fail();
    }
    function value(depth = 0) {
      if (depth > 64) fail();
      space();
      if (source[i] === '"') return string();
      if (source[i] === '{') {
        i++; space(); const result = Object.create(null);
        if (source[i] === '}') { i++; return result; }
        while (i < source.length) {
          space(); if (source[i] !== '"') fail();
          const key = string(); space();
          if (Object.hasOwn(result, key) || source[i++] !== ':') fail();
          result[key] = value(depth + 1); space();
          const c = source[i++]; if (c === '}') return result; if (c !== ',') fail();
        }
        fail();
      }
      if (source[i] === '[') {
        i++; space(); const result = [];
        if (source[i] === ']') { i++; return result; }
        while (i < source.length) {
          result.push(value(depth + 1)); space();
          const c = source[i++]; if (c === ']') return result; if (c !== ',') fail();
        }
        fail();
      }
      for (const [literal, result] of [['true', true], ['false', false], ['null', null]]) {
        if (source.startsWith(literal, i)) { i += literal.length; return result; }
      }
      const match = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(source.slice(i));
      if (!match || match.index !== 0) fail();
      i += match[0].length;
      const number = Number(match[0]);
      if (!Number.isSafeInteger(number)) fail();
      return number;
    }
    const result = value(); space(); if (i !== source.length) fail(); return result;
  }

  function canonical(value) {
    function serialize(item) {
      if (item === null || typeof item === 'boolean') return JSON.stringify(item);
      if (typeof item === 'number') { if (!Number.isSafeInteger(item)) fail(); return JSON.stringify(item); }
      if (typeof item === 'string') { if (!text(item)) fail(); return JSON.stringify(item); }
      if (Array.isArray(item)) return '[' + item.map(serialize).join(',') + ']';
      if (!object(item)) fail();
      return '{' + Object.keys(item).sort((a, b) => {
        const x = [...a].map(c => c.codePointAt(0)), y = [...b].map(c => c.codePointAt(0));
        for (let j = 0; j < Math.min(x.length, y.length); j++) if (x[j] !== y[j]) return x[j] - y[j];
        return x.length - y.length;
      }).map(key => JSON.stringify(key) + ':' + serialize(item[key])).join(',') + '}';
    }
    return encoder.encode(serialize(value));
  }

  function b64(bytes) {
    let binary = ''; for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(binary);
  }
  function unb64(value, size) {
    if (typeof value !== 'string' || value.length > MAX_FILE * 2) fail();
    let bytes;
    try { bytes = Uint8Array.from(atob(value), c => c.charCodeAt(0)); } catch { fail(); }
    if (b64(bytes) !== value || (size !== undefined && bytes.length !== size)) fail();
    return bytes;
  }
  const random = length => crypto.getRandomValues(new Uint8Array(length));
  function validatePassword(password) {
    if (!text(password) || charLength(password) < 8 || charLength(password) > 128) throw new Error('Мастер-пароль должен содержать от 8 до 128 символов.');
  }
  async function derive(password, salt) {
    validatePassword(password);
    return argon2id({ password: encoder.encode(password), salt, parallelism: 4, iterations: 3, memorySize: 65536, hashLength: 32, outputType: 'binary' });
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  function recoveryString(bytes = random(32)) {
    let bits = 0, buffer = 0, result = '';
    for (const byte of bytes) { buffer = (buffer << 8) | byte; bits += 8; while (bits >= 5) { bits -= 5; result += alphabet[(buffer >>> bits) & 31]; } }
    if (bits) result += alphabet[(buffer << (5 - bits)) & 31];
    return result;
  }
  function recoveryBytes(value) {
    if (typeof value !== 'string' || !/^[A-Z2-7]{52}$/i.test(value)) fail();
    let bits = 0, buffer = 0; const result = [];
    for (const c of value.toUpperCase()) { buffer = (buffer << 5) | alphabet.indexOf(c); bits += 5; if (bits >= 8) { bits -= 8; result.push((buffer >>> bits) & 255); } }
    const bytes = new Uint8Array(result);
    if (bytes.length !== 32 || recoveryString(bytes) !== value.toUpperCase()) fail(); return bytes;
  }
  async function aes(key, mode, data, nonce, aad) {
    const imported = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, [mode]);
    return new Uint8Array(await crypto.subtle[mode]({ name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 }, imported, data));
  }
  async function seal(key, plaintext, aad) { const nonce = random(12); return { nonce: b64(nonce), ciphertext: b64(await aes(key, 'encrypt', plaintext, nonce, aad)) }; }
  async function unseal(key, box, aad) {
    if (!keys(box, ['nonce', 'ciphertext'])) fail();
    try { return await aes(key, 'decrypt', unb64(box.ciphertext), unb64(box.nonce, 12), aad); } catch { fail(); }
  }
  function wrapperAAD(base, kind) { const a = canonical(base), b = encoder.encode('/' + kind); return new Uint8Array([...a, ...b]); }
  function baseHeader(header) { return Object.fromEntries(Object.entries(header).filter(([k]) => !['master', 'recovery', 'recovery_base'].includes(k))); }
  function inspect(bytes) {
    const envelope = parseStrict(bytes);
    if (!keys(envelope, ['header', 'payload'])) fail();
    const h = envelope.header;
    const required = ['format', 'version', 'vault_id', 'epoch', 'kdf', 'salt', 'master', 'recovery'];
    if (!keys(h, required) && !keys(h, [...required, 'recovery_base'])) fail();
    if (h.format !== 'PMVAULT' || h.version !== 1 || !uuidPattern.test(h.vault_id) || !Number.isInteger(h.epoch) || h.epoch < 1 || h.epoch > 2 ** 31 || decoder.decode(canonical(h.kdf)) !== decoder.decode(canonical(KDF))) fail();
    unb64(h.salt, 16); return envelope;
  }
  async function createVault(password) {
    validatePassword(password);
    const salt = random(16), key = random(32), recovery = recoveryString();
    const base = { format: 'PMVAULT', version: 1, vault_id: crypto.randomUUID(), epoch: 1, kdf: KDF, salt: b64(salt) };
    const masterKey = await derive(password, salt);
    try {
      const header = { ...base, master: await seal(masterKey, key, wrapperAAD(base, 'master')), recovery: await seal(recoveryBytes(recovery), key, wrapperAAD(base, 'recovery')) };
      return { access: { header, key }, recovery, document: newDocument() };
    } finally { masterKey.fill(0); }
  }
  async function encodeVault(access, document) {
    const bytes = canonical({ header: access.header, payload: await seal(access.key, canonical(document), canonical(access.header)) });
    if (bytes.length > MAX_FILE) throw new Error('Хранилище превышает 16 МиБ.'); return bytes;
  }
  async function unlockVault(bytes, secret, recovery = false) {
    const opened = await unlockPayload(bytes, secret, recovery);
    opened.document = validateDocument(opened.document); return opened;
  }
  async function unlockPayload(bytes, secret, recovery = false) {
    const envelope = inspect(bytes), h = envelope.header, base = baseHeader(h);
    const wrapping = recovery ? recoveryBytes(secret) : await derive(secret, unb64(h.salt, 16));
    let key;
    try { key = await unseal(wrapping, h[recovery ? 'recovery' : 'master'], wrapperAAD(recovery ? h.recovery_base || base : base, recovery ? 'recovery' : 'master')); }
    finally { wrapping.fill(0); }
    if (key.length !== 32) fail();
    const document = parseStrict(await unseal(key, envelope.payload, canonical(h)));
    return { access: { header: h, key }, document };
  }
  async function decodeVault(access, bytes) {
    return validateDocument(await decodePayload(access, bytes));
  }
  async function decodePayload(access, bytes) {
    const envelope = inspect(bytes);
    if (decoder.decode(canonical(envelope.header)) !== decoder.decode(canonical(access.header))) fail();
    return parseStrict(await unseal(access.key, envelope.payload, canonical(access.header)));
  }
  async function changePassword(access, password) {
    validatePassword(password);
    const salt = random(16), base = { ...baseHeader(access.header), salt: b64(salt) };
    const recoveryBase = access.header.recovery_base || baseHeader(access.header);
    const wrapping = await derive(password, salt);
    try { return { key: access.key, header: { ...base, recovery_base: recoveryBase, recovery: access.header.recovery, master: await seal(wrapping, access.key, wrapperAAD(base, 'master')) } }; }
    finally { wrapping.fill(0); }
  }
  function newDocument() {
    return { schema: 1, entries: {}, categories: {}, category_parents: {}, tombstones: {}, drafts: {}, settings: { theme: 'system', lock_minutes: 30 }, revision: 0, sync: null };
  }
  function timestamp(value) { return text(value) && /(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value)); }
  function validFields(value, extra) {
    // Preserve old wire values exactly: adding empty fields would reuse causal dots.
    return object(value) && keys(value, [...FIELDS.filter(f => !optionalFields.includes(f) || Object.hasOwn(value, f)), ...extra, ...(Object.hasOwn(value, 'entry_type') ? ['entry_type'] : []), ...(Object.hasOwn(value, 'additional_fields') ? ['additional_fields'] : []), ...(Object.hasOwn(value, 'color') ? ['color'] : []), ...(Object.hasOwn(value, 'allow_spaces') ? ['allow_spaces'] : [])]) &&
      (!Object.hasOwn(value, 'allow_spaces') || typeof value.allow_spaces === 'boolean') &&
      (!Object.hasOwn(value, 'color') || (typeof value.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(value.color))) &&
      (!Object.hasOwn(value, 'additional_fields') || (object(value.additional_fields) && Object.entries(value.additional_fields).every(([key, items]) => EXTRA_FIELDS.includes(key) && Array.isArray(items) && items.length <= 100 && items.every(item => text(item) && charLength(item) <= 100000)))) &&
      (!Object.hasOwn(value, 'entry_type') || ['account', 'password'].includes(value.entry_type)) &&
      FIELDS.every(f => !Object.hasOwn(value, f) || (text(value[f]) && charLength(value[f]) <= 100000)) &&
      (value.entry_type !== 'password' || (!Object.values(value.additional_fields || {}).some(items => items.length) && FIELDS.every(f => ['title', 'password', 'note'].includes(f) || !value[f]) && (!extra.includes('id') || !!value.password)));
  }
  function validateRecord(entry, id) {
    if (!validFields(entry, ['id', 'category', 'deleted_at', 'updated_at']) || entry.id !== id || !uuidPattern.test(id)) fail();
    if (!entry.title.trim()) fail();
    if (entry.category !== null && !uuidPattern.test(entry.category)) fail();
    for (const field of ['deleted_at', 'updated_at']) if (entry[field] !== null && !timestamp(entry[field])) fail();
  }
  function validateDocument(doc) {
    if (object(doc) && !Object.hasOwn(doc, 'sync')) doc.sync = null;
    if (object(doc) && !Object.hasOwn(doc, 'category_parents')) doc.category_parents = {};
    if (!keys(doc, Object.keys(newDocument())) || doc.schema !== 1 || !Number.isSafeInteger(doc.revision) || doc.revision < 0) fail();
    for (const field of ['entries', 'categories', 'tombstones', 'drafts', 'settings']) if (!object(doc[field])) fail();
    for (const [id, name] of Object.entries(doc.categories)) if (!uuidPattern.test(id) || !text(name) || !name.trim() || charLength(name) > 256) fail();
    validateParents(doc);
    for (const [id, entry] of Object.entries(doc.entries)) { validateRecord(entry, id); if (entry.category !== null && !Object.hasOwn(doc.categories, entry.category)) fail(); }
    for (const [id, time] of Object.entries(doc.tombstones)) if (!uuidPattern.test(id) || Object.hasOwn(doc.entries, id) || !timestamp(time)) fail();
    for (const [id, draft] of Object.entries(doc.drafts)) {
      if (id !== 'new' && !uuidPattern.test(id)) fail();
      if (!validFields(draft, ['category']) || (draft.category !== null && typeof draft.category !== 'string')) fail();
    }
    const s = doc.settings;
    if (Object.keys(s).some(k => !['theme', 'accent_color', 'lock_minutes', 'generator', 'sync_minutes', 'category_colors', 'check_updates', 'vault_name', 'entry_input'].includes(k)) || !['system', 'light', 'dark'].includes(s.theme) || !Number.isInteger(s.lock_minutes) || s.lock_minutes < 1 || s.lock_minutes > 1440) fail();
    if (Object.hasOwn(s, 'accent_color') && (typeof s.accent_color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(s.accent_color))) fail();
    if (Object.hasOwn(s, 'sync_minutes') && (!Number.isInteger(s.sync_minutes) || s.sync_minutes < 0 || s.sync_minutes > 1440)) fail();
    if (s.category_colors !== undefined && (!object(s.category_colors) || Object.entries(s.category_colors).some(([id, color]) => !uuidPattern.test(id) || typeof color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(color)))) fail();
    if (Object.hasOwn(s, 'vault_name') && (typeof s.vault_name !== 'string' || !s.vault_name.trim() || charLength(s.vault_name) > 100 || /[\x00-\x1f]/.test(s.vault_name))) fail();
    if (Object.hasOwn(s, 'check_updates') && typeof s.check_updates !== 'boolean') fail();
    if (Object.hasOwn(s, 'entry_input')) {
      const input = s.entry_input;
      if (!object(input) || Object.keys(input).some(key => !['check', 'hidden'].includes(key)) ||
          (Object.hasOwn(input, 'check') && typeof input.check !== 'boolean')) fail();
      const hidden = input.hidden;
      if (Object.hasOwn(input, 'hidden') && (!object(hidden) || Object.entries(hidden).some(([field, items]) =>
        !['site', 'username', 'email', 'phone'].includes(field) || !Array.isArray(items) || items.length > 1000 ||
        items.some(item => !text(item) || charLength(item) > 100000)))) fail();
    }
    if (s.generator) generate(s.generator, true);
    if (doc.sync !== null) validateSync(doc.sync);
    return doc;
  }
  function validateSync(meta) {
    if (!keys(meta, ['state', 'pending', 'published', 'seen']) || !keys(meta.state, ['vector', 'registers']) || !object(meta.seen)) fail();
    const { vector, registers } = meta.state;
    if (!object(vector) || Object.keys(vector).length > 4096 || !object(registers) || Object.keys(registers).length > 50000) fail();
    for (const [actor, counter] of Object.entries(vector)) if (!uuidPattern.test(actor) || !Number.isSafeInteger(counter) || counter < 1) fail();
    const dots = new Set();
    for (const [key, variants] of Object.entries(registers)) {
      const [kind, id, extra] = key.split(':');
      if (extra || !['entry', 'category', 'category_parent', 'category_color'].includes(kind) || !uuidPattern.test(id) || !object(variants) || !Object.keys(variants).length || Object.keys(variants).length > 4096) fail();
      for (const [dot, value] of Object.entries(variants)) {
        const [actor, counter, tail] = dot.split(':');
        if (tail || !uuidPattern.test(actor) || !/^[1-9]\d*$/.test(counter) || !Number.isSafeInteger(Number(counter)) || Number(counter) > (vector[actor] || 0) || dots.has(dot)) fail();
        dots.add(dot);
        if (kind === 'category_color') { if (value !== null && (typeof value !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(value))) fail(); }
        else if (kind === 'category_parent') { if (value !== null && (typeof value !== 'string' || !uuidPattern.test(value))) fail(); }
        else if (kind === 'category') { if (value !== null && (!text(value) || !value.trim() || charLength(value) > 256)) fail(); }
        else if (keys(value, ['purged_at'])) { if (!timestamp(value.purged_at)) fail(); }
        else validateRecord(value, id);
      }
    }
    if (Object.keys(meta.seen).length > 10000 || (meta.published !== null && !/^[0-9a-f]{64}$/.test(meta.published))) fail();
    for (const [id, observation] of Object.entries(meta.seen)) {
      if (!uuidPattern.test(id) || !keys(observation, ['digest', 'vector']) || !/^[0-9a-f]{64}$/.test(observation.digest) || !object(observation.vector)) fail();
      for (const [actor, counter] of Object.entries(observation.vector)) if (!uuidPattern.test(actor) || !Number.isSafeInteger(counter) || counter < 1) fail();
    }
    if (meta.pending !== null && (!keys(meta.pending, ['id', 'blob', 'state_id']) || !uuidPattern.test(meta.pending.id) || unb64(meta.pending.blob).length > 4 * 1024 * 1024 || !/^[0-9a-f]{64}$/.test(meta.pending.state_id))) fail();
  }
  function trackChanges(before, after, actor) {
    if (!after.sync) return;
    const shared = doc => Object.fromEntries([...Object.entries(doc.categories).map(([id, v]) => ['category:' + id, v]), ...Object.entries(doc.category_parents || {}).map(([id, v]) => ['category_parent:' + id, v]), ...Object.entries(doc.settings.category_colors || {}).filter(([id]) => Object.hasOwn(doc.categories, id)).map(([id, v]) => ['category_color:' + id, v]), ...Object.entries(doc.entries).map(([id, v]) => ['entry:' + id, v]), ...Object.entries(doc.tombstones).map(([id, v]) => ['entry:' + id, { purged_at: v }])]);
    const a = shared(before), b = shared(after), state = after.sync.state;
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (JSON.stringify(a[key]) === JSON.stringify(b[key])) continue;
      const variants = state.registers[key] || {};
      if (new Set(Object.values(variants).map(v => decoder.decode(canonical(v)))).size > 1) throw new Error('Для этой записи есть конфликт. Сначала разрешите его в Windows-приложении.');
      const count = (state.vector[actor] || 0) + 1;
      state.vector[actor] = count;
      state.registers[key] = { [actor + ':' + count]: structuredClone(b[key] ?? null) };
    }
  }
  const defaultGenerator = { length: 20, count: 1, lower: true, upper: true, digits: true, symbols: true, exclude_similar: false };
  function generate(options = defaultGenerator, validateOnly = false) {
    if (!keys(options, Object.keys(defaultGenerator)) || !Number.isInteger(options.length) || options.length < 8 || options.length > 128 || !Number.isInteger(options.count) || options.count < 1 || options.count > 100) throw new Error('Длина: 8–128. Количество: 1–100.');
    const choices = [['lower', 'abcdefghijklmnopqrstuvwxyz'], ['upper', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'], ['digits', '0123456789'], ['symbols', '!@#$%^&*()-_=+[]{};:,.?/']];
    for (const name of ['lower', 'upper', 'digits', 'symbols', 'exclude_similar']) if (typeof options[name] !== 'boolean') fail();
    const groups = choices.filter(([name]) => options[name]).map(([, chars]) => options.exclude_similar ? [...chars].filter(c => !'Il1O0o|'.includes(c)).join('') : chars);
    if (!groups.length) throw new Error('Выберите хотя бы одну группу символов.');
    if (validateOnly) return [];
    const chars = groups.join(''), ceiling = Math.floor(256 / chars.length) * chars.length;
    const result = [];
    for (let n = 0; n < options.count; n++) {
      while (true) {
        let password = '';
        while (password.length < options.length) for (const byte of random(options.length * 2)) { if (byte < ceiling) password += chars[byte % chars.length]; if (password.length === options.length) break; }
        if (groups.every(group => [...password].some(c => group.includes(c)))) { result.push(password); break; }
      }
    }
    return result;
  }

  return { MAX_FILE, KDF, FIELDS, passwordTitle, charLength, parseStrict, canonical, b64, unb64, validatePassword, recoveryString, inspect, createVault, encodeVault, unlockVault, unlockPayload, decodeVault, decodePayload, changePassword, newDocument, validateDocument, trackChanges, defaultGenerator, generate };
})();

// search.js
const searchModule = (() => {
  const { FIELDS } = coreModule;

  function matchesEntry(entry, query) {
    const text = query.trim().toLocaleLowerCase('ru');
    const values = [...FIELDS.map(field => entry[field] || ''), ...Object.values(entry.additional_fields || {}).flat()];
    if (values.some(value => value.toLocaleLowerCase('ru').includes(text))) return true;
    const digits = /^\+?[0-9\s().-]+$/.test(text) ? text.replace(/[^0-9]/g, '') : '';
    return !!digits && values.some(value => (value.match(/\+?[0-9][0-9\s().-]*/g) || [])
      .some(number => number.replace(/[^0-9]/g, '').includes(digits)));
  }

  return { matchesEntry };
})();

// suggestions.js
const suggestionsModule = (() => {
  const SUGGESTION_FIELDS = ['email', 'phone', 'username', 'site'];

  function suggestionSources(doc, field) {
    if (!SUGGESTION_FIELDS.includes(field)) return [];
    const values = new Map();
    const hidden = new Set(doc.settings?.entry_input?.hidden?.[field] || []);
    for (const entry of Object.values(doc.entries)) {
      if (entry.deleted_at) continue;
      for (const value of [entry[field], ...(entry.additional_fields?.[field] || [])]) {
        const key = value?.toLowerCase();
        if (key && !/[\s\u0085]$/u.test(value) && !hidden.has(key) && !values.has(key)) values.set(key, {value, entry});
      }
    }
    return [...values.values()].sort((a, b) => a.value.localeCompare(b.value, 'ru'));
  }

  function suggestions(doc, field) {
    return suggestionSources(doc, field).map(item => item.value);
  }

  function hideSuggestion(doc, field, value) {
    const preferences = doc.settings.entry_input ??= {};
    preferences.hidden ??= {};
    const hidden = preferences.hidden[field] ??= [];
    const key = value.toLowerCase();
    if (hidden.includes(key)) return;
    if (hidden.length >= 1000) throw new Error('Список скрытых подсказок для этого поля заполнен.');
    hidden.push(key);
  }

  return { SUGGESTION_FIELDS, suggestionSources, suggestions, hideSuggestion };
})();

// entry-review.js
const entryReviewModule = (() => {
  const { additionalFields } = additionalFieldsModule;
  const { SUGGESTION_FIELDS } = suggestionsModule;

  const SPACE_MESSAGE = 'Знак пробела запрещено писать в записях (доступно только через продвинутые настройки)';
  const CREDENTIAL_FIELDS = ['email', 'phone', 'username', 'site', 'password', 'second_password', 'old_passwords'];
  const FIELD_NAMES = {
    title: 'название', site: 'сайт', username: 'логин', email: 'почта', phone: 'телефон',
    password: 'пароль', second_password: 'второй пароль', old_passwords: 'старые пароли',
    note: 'заметка', category: 'категория', color: 'цвет', entry_type: 'тип записи', allow_spaces: 'разрешение пробелов'
  };
  const hasSpace = value => /[\s\u0085]/u.test(value);
  const clean = value => value.replace(/[\s\u0085]/gu, '');
  function spaceFields(entry, fields = CREDENTIAL_FIELDS) {
    if (entry.allow_spaces) return [];
    return fields.filter(field => [entry[field] || '', ...(entry.additional_fields?.[field] || [])].some(hasSpace));
  }
  function spaceProblems(doc) {
    return Object.values(doc.entries).map(entry => ({entry, fields: spaceFields(entry, SUGGESTION_FIELDS)})).filter(item => item.fields.length);
  }
  function repairSpaces(doc) {
    for (const {entry, fields} of spaceProblems(doc)) {
      for (const field of fields) {
        if (Object.hasOwn(entry, field)) entry[field] = clean(entry[field]);
        if (entry.additional_fields?.[field]) entry.additional_fields[field] = entry.additional_fields[field].map(clean);
      }
      entry.updated_at = new Date().toISOString();
    }
  }

  function categoryPath(doc, id) {
    const names = [];
    while (id) {
      names.unshift(doc.categories[id]);
      id = doc.category_parents?.[id];
    }
    return names.join(' / ');
  }

  function entryChanges(before, after) {
    const changes = [];
    const ids = new Set([...Object.keys(before.entries), ...Object.keys(after.entries), ...Object.keys(after.tombstones)]);
    for (const id of ids) {
      const a = before.entries[id], b = after.entries[id], fields = [];
      if (!b) {
        if (a || !Object.hasOwn(before.tombstones, id)) fields.push(Object.hasOwn(after.tombstones, id) ? 'Удалена окончательно' : 'Отсутствует в версии');
      } else if (!a) {
        fields.push(b.deleted_at ? 'Добавлена в корзину' : 'Добавлена');
      } else {
        if (!!a.deleted_at !== !!b.deleted_at) fields.push(b.deleted_at ? 'В корзине' : 'Восстановлена из корзины');
        const extraA = additionalFields(a), extraB = additionalFields(b);
        for (const [key, label] of Object.entries(FIELD_NAMES)) {
          if ((a[key] ?? '') !== (b[key] ?? '') || JSON.stringify(extraA[key] || []) !== JSON.stringify(extraB[key] || []))
            fields.push('Изменено поле «' + label + '»');
        }
        if (a.category && a.category === b.category && categoryPath(before, a.category) !== categoryPath(after, b.category)) fields.push('Изменён путь категории');
      }
      if (fields.length) changes.push({ id, title: b?.title || a?.title || id, fields });
    }
    return changes.sort((a, b) => a.title.localeCompare(b.title, 'ru') || a.id.localeCompare(b.id));
  }

  return { SPACE_MESSAGE, CREDENTIAL_FIELDS, FIELD_NAMES, hasSpace, spaceFields, spaceProblems, repairSpaces, entryChanges };
})();

// vault-runtime.js
const vaultRuntimeModule = (() => {
  const { normalizeParents } = categoriesModule;
  const { canonical, newDocument, validateDocument, encodeVault, decodePayload, inspect, b64, unb64 } = coreModule;
  const { entryChanges } = entryReviewModule;
  const core = coreModule;
  const androidVault = globalThis.AndroidVault;
  const localMode = globalThis.pmLocalMode === true;

  async function localRequest(path, { blob, file, previousHash } = {}) {
   const key = document.querySelector('meta[name="pm-local-token"]')?.content;
   if (!key || key === '__PM_LOCAL_TOKEN__') throw new Error('????????? WebMainLocal.exe.');
   const headers = { 'X-PM-Local': key };
   if (file) {
     headers['X-PM-File'] = file;
     headers['X-PM-Hash'] = previousHash;
   }
   const response = await fetch(path, { method: 'POST', headers, body: blob });
   if (!response.ok) throw new Error(await response.text() || '????????? ?????????? ?? ????????.');
   return response;
  }

  async function localGoogle(action) {
   const response = await localRequest('/google/' + action);
   return response.status === 204 ? null : response.json();
  }

  ﻿// Disk contains only authenticated encrypted envelopes and their encrypted history.
  const records = new Map();
  let startupError;
  try {
  if (androidVault) {
  const disk = JSON.parse(androidVault.readVaults());
  if (!Array.isArray(disk)) throw new Error(disk.error || 'Локальное сохранение повреждено.');
  for (const item of disk) {
    const blob = unb64(item.blob); inspect(blob);
    records.set(item.id, {...item, blob, backups:(item.backups || []).map(value => unb64(value))});
  }
  }
  } catch(error) { startupError = error; }
  function requireStorage() { if (startupError) throw startupError; }
  function flush(next) {
    requireStorage();
    const serialized = [...next.values()].map(record => ({
      id:record.id, name:record.name, blob:b64(record.blob), backups:(record.backups || []).map(b64),
      updatedAt:record.updatedAt, sequence:record.sequence, drive:record.drive || null,
      cloudPending:!!record.cloudPending, filePending:false, memoryOnly:false, wire:record.wire || null
    }));
    const result = JSON.parse(androidVault.writeVaults(JSON.stringify(serialized)));
    if (result.error) throw new Error(result.error);
  }
  let browserDatabase;
  function openBrowserDatabase() {
    if (!browserDatabase) {
      browserDatabase = new Promise((resolve, reject) => {
        const request = indexedDB.open('password-manager-v2', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('vaults', { keyPath: 'id' });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      }).catch(error => { browserDatabase = undefined; throw error; });
    }
    return browserDatabase;
  }
  async function browserStorage(mode, action) {
    const db = await openBrowserDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('vaults', mode);
      let result, failure;
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(failure || transaction.error);
      action(transaction.objectStore('vaults'), value => { result = value; }, error => {
        failure = error;
        transaction.abort();
      });
    });
  }
  const listVaults = async () => {
    if (androidVault) { requireStorage(); return [...records.values()].map(v => ({...v})); }
    return browserStorage('readonly', (store, done) => {
      const request = store.getAll();
      request.onsuccess = () => done(request.result);
    });
  };
  const getVault = async id => {
    if (androidVault) return records.get(id);
    return browserStorage('readonly', (store, done) => {
      const request = store.get(id);
      request.onsuccess = () => done(request.result);
    });
  };
  function checkedRecord(record, current) {
    if (current && (current.sequence || 0) !== (record.sequence || 0)) {
      throw new Error('????????? ?????????. ???????? ?????????? ??????.');
    }
    return {...record, sequence:(current?.sequence || 0)+1};
  }
  async function putVault(record) {
    inspect(record.blob);
    if (androidVault) {
      const saved = checkedRecord({...record, filePending:false, memoryOnly:false}, records.get(record.id));
      const next = new Map(records); next.set(saved.id, saved); flush(next); records.set(saved.id, saved);
      return saved;
    }
    return browserStorage('readwrite', (store, done, fail) => {
      const request = store.get(record.id);
      request.onsuccess = () => {
        try {
          const saved = checkedRecord(record, request.result);
          store.put(saved);
          done(saved);
        } catch (error) { fail(error); }
      };
    });
  }
  async function forgetVault(id) {
    if (!androidVault) return browserStorage('readwrite', store => store.delete(id));
    const next = new Map(records); next.delete(id); flush(next); records.delete(id);
  }
  async function saveSnapshot(record, blob, metadataOnly = false) {
    return putVault({...record, blob, updatedAt:new Date().toISOString(), cloudPending:!!record.drive,
      filePending:!!record.fileHandle,
      backups:metadataOnly ? record.backups || [] : [record.blob,...record.backups || []].filter(Boolean).slice(0,7)});
  }
  // OAuth consent runs in the system browser. The bearer session stays in Android Keystore.
  const SCOPE='https://www.googleapis.com/auth/drive.file';
  let token=null, expiry=0, epoch=0, paired=androidVault?.hasSession() ?? false, renewing;
  const pending=new Map();
  if (androidVault) globalThis.pmAuthResult = (id, result) => {
   const request = pending.get(id);
   if (!request) return;
   pending.delete(id);
   clearTimeout(request.timer);
   if (result.error) request.reject(Object.assign(new Error(result.error), {code: result.code}));
   else request.resolve(result.value);
  };
  function call(path, body = {}) {
   return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => {
     pending.delete(id);
     reject(new Error('Нет ответа от сервиса подключения Google Drive (' + path + ').'));
    }, 45000);
    pending.set(id, {resolve, reject, timer});
    try {
     androidVault.authRequest(id, path, JSON.stringify(body));
    } catch (error) {
     pending.delete(id);
     clearTimeout(timer);
     reject(error);
    }
   });
  }
  function accept(value) {
   const seconds = Number(value.expires_in);
   if (typeof value.access_token !== 'string' || !value.access_token || !Number.isFinite(seconds) || seconds <= 0) {
    throw new Error('Google не подтвердил доступ.');
   }
   token = value.access_token;
   expiry = Date.now() + seconds * 1000 - Math.min(30000, seconds * 500);
   paired = true;
   return token;
  }
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function requestAccess(generation, waitForNewSession = false) {
   const deadline = waitForNewSession ? Date.now() + 75000 : 0;
   let delay = 1500;
   while (generation === epoch) {
    try {
     const result = await call('token');
     if (generation !== epoch) break;
     return accept(result);
    } catch (error) {
     if (generation !== epoch) break;
     if (error.code === 'session_expired' && Date.now() + delay < deadline) {
      await wait(delay);
      delay = Math.min(delay * 2, 10000);
      continue;
     }
     if (['session_expired', 'access_revoked', 'session_read'].includes(error.code)) {
      paired = false;
      token = null;
      expiry = 0;
     }
     throw error;
    }
   }
   throw new Error('Обмен остановлен.');
  }
  async function initializeGoogleSession(){return connected();}
  const persistentSessionEnabled=()=>!!androidVault;
  const redirectPreferred=()=>false;
  const validClientId=value=>typeof value==='string'&&value.endsWith('.apps.googleusercontent.com');
  let googleLoader;
  function loadGoogle() {
   if (localMode || androidVault || globalThis.google?.accounts?.oauth2) return Promise.resolve();
   googleLoader ??= new Promise((resolve, reject) => {
     const script = document.createElement('script');
     script.src = 'https://accounts.google.com/gsi/client';
     script.onload = resolve;
     script.onerror = () => {
       script.remove();
       googleLoader = undefined;
       reject(new Error('?? ??????? ????????? ???? Google.'));
     };
     document.head.append(script);
   });
   return googleLoader;
  }
  function authorizeBrowser(clientId, generation) {
   return new Promise((resolve, reject) => {
     const oauth = globalThis.google?.accounts?.oauth2;
     if (!oauth || !validClientId(clientId)) throw new Error('???? Google ?? ????????.');
     const client = oauth.initTokenClient({
       client_id: clientId,
       scope: SCOPE,
       callback(response) {
         if (generation !== epoch) return reject(new Error('???? ???????.'));
         if (response.error || !oauth.hasGrantedAllScopes(response, SCOPE)) {
           return reject(new Error('Google ?? ??????????? ?????? ? Drive.'));
         }
         try { resolve(accept(response)); } catch (error) { reject(error); }
       },
       error_callback: () => reject(new Error('???? Google ?? ????????.')),
     });
     client.requestAccessToken();
   });
  }
  async function ensureAccessToken(){
   if(token&&Date.now()<expiry)return token;
   if(!paired || (!androidVault && !localMode))throw new Error('Подключите Google Drive.');
   if (!renewing) {
     const generation = epoch;
     const request = localMode ? localGoogle('token').then(value => {
       if (generation !== epoch) throw new Error('????? ??????????.');
       return accept(value);
     }) : requestAccess(generation);
     renewing = request.finally(() => { renewing = null; });
   }
   return renewing;
  }
  function accessToken(){if(!token||Date.now()>=expiry)throw new Error('Обновите подключение Google Drive.');return token;}
  const connected=()=>androidVault || localMode ? paired : !!token && Date.now()<expiry;
  function clearGoogle(){token=null;expiry=0;cancelGoogleLogin();}
  function cancelGoogleLogin(){epoch++;}
  async function cancelLocalGoogleLogin() {
   if (localMode) await localGoogle('cancel');
  }
  async function disconnectGoogle() {
   const previous = token;
   clearGoogle(); paired = false;
   if (localMode) await localGoogle('logout');
   else if (androidVault) await call('logout');
   else if (previous) await new Promise((resolve, reject) => {
     globalThis.google.accounts.oauth2.revoke(previous, result => {
       if (result.successful) resolve();
       else reject(new Error('Google ?? ?????????? ????? ???????.'));
     });
   });
  }
  async function authorize(clientId){
   const generation=++epoch;
   if (localMode) {
     const value = await localGoogle('authorize');
     if (generation !== epoch) throw new Error('???? ???????.');
     return accept(value);
   }
   if (!androidVault) return authorizeBrowser(clientId, generation);
   const bytes=()=>crypto.getRandomValues(new Uint8Array(32));
   const url64=b=>btoa(String.fromCharCode(...b)).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
   const state=url64(bytes()), verifier=url64(bytes());
   const challenge=url64(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))));
   androidVault.connect(state,challenge);
   const deadline=Date.now()+180000;
   let consecutiveNetworkErrors = 0;
   while(Date.now()<deadline&&epoch===generation){
    await wait(1500);
    if (epoch !== generation) break;
    let result;
    try {
     result = await call('pair', {state, verifier});
     consecutiveNetworkErrors = 0;
    } catch (error) {
     if (epoch !== generation) break;
     if (!['transport_retry', 'transport_dns'].includes(error.code) || ++consecutiveNetworkErrors >= 3 || Date.now() >= deadline) throw error;
     await wait(1000 * consecutiveNetworkErrors);
     continue;
    }
    if(epoch!==generation)throw new Error('Вход отменён.');
    if (result.paired) {
     token = null;
     expiry = 0;
     paired = true;
     return requestAccess(generation, true);
    }
   }
   throw new Error('Вход Google не завершён. Повторите подключение.');
  }
  const authorizeRedirect=authorize;
  const latestAndroidRelease = () => call('release');

  // PMVAULT sync protocol 1. Keys stay in vault-worker; no wall-clock winner.
  const text = value => new TextDecoder().decode(canonical(value));
  const clone = value => structuredClone(value);
  const same = (a, b) => text(a) === text(b);
  const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
  const MAX_CLOUD = 4 * 1024 * 1024;
  async function digest(bytes) { return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(v => v.toString(16).padStart(2, '0')).join(''); }
  function validateState(state) {
    const doc = newDocument(); doc.sync = { state, pending: null, published: null, seen: {} }; validateDocument(doc); return state;
  }
  const conflicted = variants => new Set(Object.values(variants).map(text)).size > 1;
  function conflicts(state) { return Object.fromEntries(Object.entries(state.registers).filter(([, v]) => conflicted(v))); }
  function merge(left, right) {
    validateState(left); validateState(right);
    const result = { vector: {}, registers: {} }, known = new Map();
    for (const state of [left, right]) {
      for (const [actor, count] of Object.entries(state.vector)) result.vector[actor] = Math.max(result.vector[actor] || 0, count);
      for (const [key, variants] of Object.entries(state.registers)) for (const [dot, value] of Object.entries(variants)) {
        const fingerprint = text([key, value]);
        if (known.has(dot) && known.get(dot) !== fingerprint) throw new Error('Обнаружено повторное использование причинной версии. Обмен остановлен.');
        known.set(dot, fingerprint);
      }
    }
    const observed = (dot, vector) => { const [actor, count] = dot.split(':'); return (vector[actor] || 0) >= Number(count); };
    for (const key of new Set([...Object.keys(left.registers), ...Object.keys(right.registers)])) {
      const a = left.registers[key] || {}, b = right.registers[key] || {}, variants = {};
      for (const [dot, value] of Object.entries(a)) if (Object.hasOwn(b, dot) || !observed(dot, right.vector)) variants[dot] = clone(value);
      for (const [dot, value] of Object.entries(b)) if (Object.hasOwn(a, dot) || !observed(dot, left.vector)) variants[dot] = clone(value);
      if (Object.keys(variants).length) result.registers[key] = variants;
    }
    return validateState(result);
  }
  function seed(doc, actor) {
    const shared = { ...Object.fromEntries(Object.entries(doc.category_parents || {}).map(([id,v]) => ['category_parent:' + id, v])), ...Object.fromEntries(Object.entries(doc.categories).map(([id, v]) => ['category:' + id, v])),
      ...Object.fromEntries(Object.entries(doc.settings.category_colors || {}).filter(([id]) => Object.hasOwn(doc.categories, id)).map(([id, v]) => ['category_color:' + id, v])),
      ...Object.fromEntries(Object.entries(doc.entries).map(([id, v]) => ['entry:' + id, v])),
      ...Object.fromEntries(Object.entries(doc.tombstones).map(([id, v]) => ['entry:' + id, { purged_at: v }])) };
    const state = { vector: {}, registers: {} }; let count = 0;
    for (const key of Object.keys(shared).sort()) state.registers[key] = { [actor + ':' + (++count)]: clone(shared[key]) };
    if (count) state.vector[actor] = count;
    return validateState(state);
  }
  function migrateCategoryColors(doc, actor) {
    const state = doc.sync.state;
    for (const [id, color] of Object.entries(doc.settings.category_colors || {})) {
      const key = 'category_color:' + id;
      if (!Object.hasOwn(doc.categories, id) || Object.hasOwn(state.registers, key)) continue;
      const count = (state.vector[actor] || 0) + 1;
      state.vector[actor] = count;
      state.registers[key] = { [actor + ':' + count]: color };
    }
  }
  function project(document, state) {
    const doc = clone(document); doc.categories = {}; doc.category_parents = {}; doc.entries = {}; doc.tombstones = {};
    for (const [key, variants] of Object.entries(state.registers)) {
      const [kind, id] = key.split(':'); if (kind !== 'category') continue;
      const value = Object.values(variants)[0];
      if (conflicted(variants)) doc.categories[id] = document.categories[id] || 'Конфликт категории';
      else if (value !== null) doc.categories[id] = value;
    }
    for (const [key, variants] of Object.entries(state.registers)) {
      const [kind, id] = key.split(':');
      if (kind === 'category_parent') { const parent = conflicted(variants) ? document.category_parents?.[id] : Object.values(variants)[0]; if (parent) doc.category_parents[id] = parent; }
      if (kind !== 'entry') continue;
      const value = Object.values(variants)[0];
      if (conflicted(variants)) {
        if (Object.hasOwn(document.entries, id)) doc.entries[id] = clone(document.entries[id]);
        else if (Object.hasOwn(document.tombstones, id)) doc.tombstones[id] = document.tombstones[id];
      } else if (Object.hasOwn(value, 'purged_at')) doc.tombstones[id] = value.purged_at;
      else doc.entries[id] = clone(value);
    }
    const colors = Object.fromEntries(Object.entries(document.settings.category_colors || {}).filter(([id]) => Object.hasOwn(doc.categories, id)));
    for (const [key, variants] of Object.entries(state.registers)) {
      const [kind, id] = key.split(':');
      if (kind !== 'category_color' || !Object.hasOwn(doc.categories, id) || conflicted(variants)) continue;
      const color = Object.values(variants)[0];
      if (color === null) delete colors[id]; else colors[id] = color;
    }
    if (Object.keys(colors).length || Object.hasOwn(doc.settings, 'category_colors')) doc.settings.category_colors = colors;
    for (const entry of Object.values(doc.entries)) if (!Object.hasOwn(doc.categories, entry.category)) entry.category = null;
    doc.sync.state = clone(state); normalizeParents(doc); return validateDocument(doc);
  }
  async function payload(access, bytes, id) {
    if (!uuid(id) || bytes.length > MAX_CLOUD) throw new Error('Некорректная облачная версия.');
    const value = await decodePayload(access, bytes);
    if (text(Object.keys(value).sort()) !== text(['id', 'protocol', 'state']) || value.protocol !== 1 || value.id !== id) throw new Error('Некорректный протокол облачной версии.');
    validateState(value.state); return value;
  }
  async function mergeRemote(access, document, actor, remote) {
    if (!Array.isArray(remote) || remote.length > 1000 || remote.reduce((n, v) => n + v.blob.length, 0) > 64 * 1024 * 1024) throw new Error('Облачная история превышает безопасный предел.');
    let doc = clone(document);
    if (!doc.sync) doc.sync = { state: seed(doc, actor), pending: null, published: null, seen: {} };
    else migrateCategoryColors(doc, actor);
    const meta = doc.sync;
    if (meta.pending && !same(inspect(unb64(meta.pending.blob)).header, access.header)) {
      meta.seen[meta.pending.id] = { digest: await digest(unb64(meta.pending.blob)), vector: clone(meta.state.vector) }; meta.pending = null;
    }
    let state = meta.state; const parsed = [], ids = new Set();
    for (const item of remote) {
      if (!uuid(item.id) || ids.has(item.id)) throw new Error('Некорректная или повторная облачная версия.'); ids.add(item.id);
      const bytes = new Uint8Array(item.blob); if (bytes.length > MAX_CLOUD) throw new Error('Облачная версия превышает 4 МиБ.');
      const fingerprint = await digest(bytes);
      if (!same(inspect(bytes).header, access.header)) {
        if (meta.seen[item.id]?.digest === fingerprint) continue;
        throw new Error('В Drive другое хранилище или изменён мастер-пароль. Обмен остановлен; локальные данные сохранены. Объедините версии в Windows.');
      }
      const decoded = await payload(access, bytes, item.id);
      state = merge(state, decoded.state); parsed.push(decoded);
      meta.seen[item.id] = { digest: fingerprint, vector: clone(decoded.state.vector) };
    }
    meta.state = state; doc = project(doc, state);
    return { doc, meta, parsed };
  }
  async function prepare(access, document, actor, remote) {
    const { doc, meta, parsed } = await mergeRemote(access, document, actor, remote);
    const state = meta.state;
    const fingerprint = await digest(canonical([access.header, state]));
    if (!meta.pending && (meta.published !== fingerprint || !parsed.some(v => same(v.state, state)))) {
      const id = crypto.randomUUID(), bytes = await encodeVault(access, { protocol: 1, id, state });
      if (bytes.length > MAX_CLOUD) throw new Error('Облачная версия превышает 4 МиБ. Локальные данные сохранены.');
      meta.pending = { id, blob: b64(bytes), state_id: fingerprint };
    }
    doc.sync = meta; return validateDocument(doc);
  }
  async function previewChanges(access, document, actor, remote) {
    const { doc } = await mergeRemote(access, document, actor, remote);
    return entryChanges(document, doc);
  }
  async function openWireCopy(access, blob, version) {
    const value = await payload(access, blob, version);
    const doc = newDocument();
    doc.sync = { state: value.state, pending: null, published: null, seen: {} };
    return project(doc, value.state);
  }
  async function acknowledge(access, document, id, blob) {
    const doc = clone(document), pending = doc.sync?.pending;
    const expected = pending ? unb64(pending.blob) : null;
    if (!pending || pending.id !== id || expected.length !== blob.length || !expected.every((v, i) => v === blob[i])) throw new Error('Drive не подтвердил байты локальной очереди.');
    const decoded = await payload(access, blob, id);
    doc.sync.seen[id] = { digest: await digest(blob), vector: clone(decoded.state.vector) };
    doc.sync.published = pending.state_id; doc.sync.pending = null; return validateDocument(doc);
  }
  function resolve(document, actor, key, dot) {
    const doc = clone(document), variants = conflicts(doc.sync.state)[key];
    if (!variants || !Object.hasOwn(variants, dot)) throw new Error('Вариант конфликта уже изменился.');
    const count = (doc.sync.state.vector[actor] || 0) + 1;
    doc.sync.state.vector[actor] = count;
    doc.sync.state.registers[key] = { [actor + ':' + count]: clone(variants[dot]) };
    return project(doc, doc.sync.state);
  }

  function installVaultWorker() {
    const sessions = new Map();
    self.onmessage = async ({ data }) => {
      const { id, operation, args } = data;
      try {
        if (operation === 'prepare') {
          const prepared = await core.createVault(args.password), token = crypto.randomUUID();
          if (args.name !== undefined) { prepared.document.settings.vault_name = args.name; core.validateDocument(prepared.document); }
          sessions.set(token, { access: prepared.access, document: prepared.document, actor: crypto.randomUUID() });
          self.postMessage({ id, result: { token, recovery: prepared.recovery, document: prepared.document } }); return;
        }
        if (operation === 'open') {
          const opened = await (args.wire ? core.unlockPayload : core.unlockVault)(new Uint8Array(args.blob), args.secret, !!args.recovery);
          if (args.wire) {
            const payload = opened.document;
            if (payload.protocol !== 1 || payload.id !== args.version || Object.keys(payload).sort().join(',') !== 'id,protocol,state') throw new Error('Некорректная облачная версия.');
            validateState(payload.state);
            const doc = core.newDocument(); doc.sync = { state: payload.state, pending: null, published: null, seen: {} };
            opened.document = project(doc, payload.state);
          }
          let backups;
          if (args.recovery) {
            if (!Array.isArray(args.backups) || args.backups.length > 7) throw new Error('Некорректная история хранилища.');
            const previous = opened.access;
            const updated = await core.changePassword(previous, args.newPassword);
            backups = [];
            for (const blob of args.backups) backups.push(await core.encodeVault(updated, await core.decodeVault(previous, new Uint8Array(blob))));
            opened.access = updated;
          }
          const token = crypto.randomUUID(); sessions.set(token, { ...opened, actor: crypto.randomUUID() });
          self.postMessage({ id, result: { token, document: opened.document, backups } }); return;
        }
        const session = sessions.get(args.token); if (!session) throw new Error('Хранилище заблокировано.');
        if (operation === 'commit') {
          if (!session.pending || session.pending.stage !== args.stage) throw new Error('Изменения уже отменены.');
          session.document = session.pending.document; session.pending = null;
          self.postMessage({ id, result: true }); return;
        }
        if (operation === 'discard') { session.pending = null; self.postMessage({ id, result: true }); return; }
        if (operation === 'encode') {
          self.postMessage({ id, result: { blob: await core.encodeVault(session.access, session.document), document: session.document } }); return;
        }
        if (operation === 'sync-preview') {
          self.postMessage({ id, result: await previewChanges(session.access, session.document, session.actor, args.remote) }); return;
        }
        if (operation === 'compare-copy') {
          const bytes = new Uint8Array(args.blob);
          const other = args.version ? await openWireCopy(session.access, bytes, args.version) : await core.decodeVault(session.access, bytes);
          self.postMessage({ id, result: entryChanges(session.document, other) }); return;
        }
        if (operation === 'update') {
          const next = structuredClone(args.document);
          core.trackChanges(session.document, next, session.actor);
          next.revision = session.document.revision + 1;
          core.validateDocument(next);
          const blob = await core.encodeVault(session.access, next);
          const stage = crypto.randomUUID(); session.pending = { stage, document: next };
          self.postMessage({ id, result: { blob, document: next, stage } }); return;
        }
        if (['sync-prepare', 'sync-ack', 'sync-resolve'].includes(operation)) {
          let next;
          if (operation === 'sync-prepare') next = await prepare(session.access, session.document, session.actor, args.remote);
          if (operation === 'sync-ack') next = await acknowledge(session.access, session.document, args.id, new Uint8Array(args.blob));
          if (operation === 'sync-resolve') next = resolve(session.document, session.actor, args.key, args.dot);
          next.revision = session.document.revision + 1;
          const blob = await core.encodeVault(session.access, next), stage = crypto.randomUUID();
          session.pending = { stage, document: next };
          self.postMessage({ id, result: { blob, document: next, stage } }); return;
        }
        throw new Error('Неизвестная операция.');
      } catch (error) { self.postMessage({ id, error: error instanceof Error ? error.message : 'Операция не выполнена.' }); }
    };
  }

  return { localRequest, listVaults, getVault, putVault, forgetVault, saveSnapshot, SCOPE, initializeGoogleSession, persistentSessionEnabled, redirectPreferred, validClientId, loadGoogle, ensureAccessToken, accessToken, connected, clearGoogle, cancelGoogleLogin, cancelLocalGoogleLogin, disconnectGoogle, authorize, authorizeRedirect, latestAndroidRelease, MAX_CLOUD, digest, validateState, conflicted, conflicts, merge, seed, migrateCategoryColors, project, prepare, previewChanges, openWireCopy, acknowledge, resolve, installVaultWorker };
})();

// legacy.js
const legacyModule = (() => {
  // Read/export old browser vaults. No new vaults are written to this database.
  const NAME = 'personal-password-manager-v1';
  async function existingDatabase() {
    if (!globalThis.indexedDB) return null;
    if (indexedDB.databases && !(await indexedDB.databases()).some(db => db.name === NAME)) return null;
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(NAME);
      let absent = false;
      request.onupgradeneeded = () => { absent = true; request.transaction.abort(); };
      request.onerror = () => absent ? resolve(null) : reject(new Error('Не удалось прочитать прежние хранилища браузера.'));
      request.onsuccess = () => resolve(request.result);
    });
  }
  async function legacyVaults() {
    const db = await existingDatabase(); if (!db) return [];
    try {
      if (!db.objectStoreNames.contains('vaults')) return [];
      return await new Promise((resolve, reject) => {
        const request = db.transaction('vaults').objectStore('vaults').getAll();
        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(new Error('Ошибка чтения прежних хранилищ.'));
      });
    } finally { db.close(); }
  }
  async function removeLegacy(id) {
    const db = await existingDatabase(); if (!db) return;
    try { await new Promise((resolve, reject) => {
      const tx = db.transaction('vaults', 'readwrite'); tx.objectStore('vaults').delete(id);
      tx.oncomplete = resolve; tx.onerror = tx.onabort = () => reject(new Error('Не удалось удалить прежнюю браузерную копию.'));
    }); } finally { db.close(); }
  }

  return { legacyVaults, removeLegacy };
})();

// vault-names.js
const vaultNamesModule = (() => {
  function vaultName(value) {
    if (typeof value !== 'string' || !value.trim() || [...value].length > 100 || /[\x00-\x1f]/.test(value)) throw new Error('Название хранилища: от 1 до 100 символов без управляющих знаков.');
    return value.trim();
  }
  function backupName(name, date = new Date()) {
    return `${vaultName(name).replace(/[<>:"/\\|?*]/g, '_')}-Backup-${date.toISOString().slice(0, 19).replace('T', '-')}.pmvault`;
  }
  function nameFromBackup(name) {
    return typeof name === 'string' && /^.+-Backup-\d{4}-\d\d-\d\d-\d\d:\d\d:\d\d\.pmvault$/.test(name) ? name.slice(0, name.lastIndexOf('-Backup-')) : null;
  }

  return { vaultName, backupName, nameFromBackup };
})();

// cloud-backups.js
const cloudBackupsModule = (() => {
  // Only the last opened vault UUID is persisted; vault data and Google tokens stay out.
  const KEY = 'pm-last-opened-vault';
  const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
  let lastVault = null;
  function lastOpenedVault() {
    if (lastVault) return lastVault;
    try { const saved = globalThis.localStorage?.getItem(KEY); if (uuid(saved)) lastVault = saved; } catch {}
    return lastVault;
  }
  function rememberOpenedVault(value) {
    if (!uuid(value)) return;
    lastVault = value;
    try { globalThis.localStorage?.setItem(KEY, value); } catch {}
  }
  function backupTime(copy) {
    for (const value of [copy.modifiedAt, copy.createdAt]) {
      if (typeof value !== 'string' || !/(Z|[+-]\d\d:\d\d)$/.test(value)) continue;
      const time = Date.parse(value); if (Number.isFinite(time)) return time;
    }
    const match = /-Backup-(\d{4}-\d\d-\d\d)-(\d\d:\d\d:\d\d)\.pmvault$/.exec(copy.name || '');
    if (match) { const stamp = match[1] + 'T' + match[2]; const time = Date.parse(stamp + 'Z'); if (Number.isFinite(time) && new Date(time).toISOString().slice(0,19) === stamp) return time; }
    return -Infinity;
  }
  function orderedCopies(copies) {
    const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
    return [...copies].sort((a, b) => {
      const left = backupTime(a), right = backupTime(b);
      return (left === right ? 0 : left > right ? -1 : 1) || compare(a.name || '', b.name || '') || compare(a.id, b.id);
    });
  }
  function groupCopies(copies, lastVault) {
    const ordered = orderedCopies(copies);
    const latest = ordered.find(copy => lastVault && copy.vaultId === lastVault) || null;
    return { latest, others: ordered.filter(copy => copy.id !== latest?.id) };
  }
  const weekdays = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
  const months = ['янв.', 'февр.', 'мар.', 'апр.', 'мая', 'июн.', 'июл.', 'авг.', 'сент.', 'окт.', 'нояб.', 'дек.'];
  function displayTime(copy, seconds = false) {
    const time = backupTime(copy);
    if (time === -Infinity) return 'Время неизвестно';
    const date = new Date(time);
    const clock = date.toISOString().slice(11, seconds ? 19 : 16);
    return weekdays[date.getUTCDay()] + ', ' + date.getUTCDate() + ' ' + months[date.getUTCMonth()] + ' ' + date.getUTCFullYear() + ', ' + clock + ' UTC';
  }
  function copyTimes(copies) {
    const groups = new Map();
    for (const copy of copies) {
      const minute = Math.floor(backupTime(copy) / 60000);
      groups.set(minute, (groups.get(minute) || 0) + 1);
    }
    return new Map(copies.map(copy => [copy.id, displayTime(copy, groups.get(Math.floor(backupTime(copy) / 60000)) > 1)]));
  }

  return { lastOpenedVault, rememberOpenedVault, backupTime, orderedCopies, groupCopies, displayTime, copyTimes };
})();

// drive.js
const driveModule = (() => {
  // Transport receives encrypted bytes only. No vault keys or record fields.
  const { parseStrict, canonical } = coreModule;
  const { inspect } = coreModule;
  const { backupName, nameFromBackup } = vaultNamesModule;
  const { orderedCopies } = cloudBackupsModule;
  const API = 'https://www.googleapis.com/drive/v3/files';
  const APP = 'personal-password-manager-v1', FOLDER = 'application/vnd.google-apps.folder';
  const MAX = 4 * 1024 * 1024;
  const id = value => { if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(value)) throw new Error('Некорректный идентификатор Google Drive.'); return value; };
  const owned = m => m.appProperties?.pm_app === APP && m.appProperties?.pm_object === m.id;
  const equal = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  class DriveTransport {
    constructor(token, { signal, fetcher = globalThis.fetch, folder = null, cache = new Map(), vaultId = null, vaultName = 'Main' } = {}) {
      this.token = token; this.signal = signal;
      // Browser fetch is a Window/Worker method; transport must not become its receiver.
      this.fetcher = fetcher.bind(globalThis); this.folder = folder; this.cache = cache;
      this.folderIds = null; this.remote = null; this.vaultId = vaultId; this.vaultName = vaultName;
    }
    async call(method, url, { body, type, binary = false, limit = 2 * 1024 * 1024 } = {}) {
      const controller = new AbortController(), onAbort = () => controller.abort();
      this.signal?.addEventListener('abort', onAbort, { once: true });
      const timeout = setTimeout(() => controller.abort(), 30000);
      try {
        if (this.signal?.aborted) throw new DOMException('Обмен остановлен', 'AbortError');
        const response = await this.fetcher(url, { method, headers: { Authorization: 'Bearer ' + this.token, ...(type ? { 'Content-Type': type } : {}) }, body, signal: controller.signal, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' });
        if (!response.ok) {
          if (response.status === 401) throw new Error('Срок входа в Google истёк. Подключитесь заново.');
          throw new Error(`Google Drive: запрос не выполнен (${response.status}). Локальные данные сохранены.`);
        }
        if (Number(response.headers.get('content-length')) > limit) throw new Error('Ответ Drive слишком большой.');
        const reader = response.body.getReader(); const chunks = []; let size = 0;
        try {
          while (true) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > limit) throw new Error('Ответ Drive превышает безопасный предел.'); chunks.push(value); }
        } finally { await reader.cancel().catch(() => {}); }
        const bytes = new Uint8Array(size); let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
        if (this.signal?.aborted) throw new DOMException('Обмен остановлен', 'AbortError');
        return binary ? bytes : parseStrict(bytes);
      } finally { clearTimeout(timeout); this.signal?.removeEventListener('abort', onAbort); }
    }
    async list(q) {
      const files = [], pages = new Set(); let page;
      for (let n = 0; n < 100; n++) {
        const params = new URLSearchParams({ q, pageSize: '1000', fields: 'nextPageToken,incompleteSearch,files(id,name,mimeType,appProperties,size,parents,version,md5Checksum,modifiedTime,createdTime)' });
        if (page) params.set('pageToken', page);
        const value = await this.call('GET', API + '?' + params);
        if (value.incompleteSearch || !Array.isArray(value.files)) throw new Error('Drive не подтвердил полный список файлов.');
        files.push(...value.files); if (files.length > 2000) throw new Error('История Drive слишком большая.');
        if (!value.nextPageToken) return files;
        page = value.nextPageToken; if (typeof page !== 'string' || pages.has(page)) throw new Error('Некорректное продолжение списка Drive.'); pages.add(page);
      }
      throw new Error('Список Drive прочитан не полностью.');
    }
    async identity() {
      const data = await this.call('GET', 'https://www.googleapis.com/drive/v3/about?fields=user(permissionId,emailAddress)');
      return { id: id(data.user?.permissionId), email: typeof data.user.emailAddress === 'string' ? data.user.emailAddress : '' };
    }
    async generateId() { const data = await this.call('GET', API + '/generateIds?count=1&space=drive&type=files'); if (!Array.isArray(data.ids) || data.ids.length !== 1) throw new Error('Drive не выдал ID.'); return id(data.ids[0]); }
    async folders() {
      if (this.folderIds) return this.folderIds;
      const found = await this.list(`trashed = false and mimeType = '${FOLDER}' and appProperties has { key='pm_app' and value='${APP}' }`);
      let folders = found.filter(m => owned(m) && m.mimeType === FOLDER).map(m => id(m.id)).sort();
      if (this.folder && !folders.includes(this.folder)) throw new Error('Папка Drive удалена или недоступна. Автоматическая повторная загрузка остановлена.');
      if (!folders.length) {
        const identity = await this.generateId(), metadata = { id: identity, name: 'Менеджер паролей', mimeType: FOLDER, appProperties: { pm_app: APP, pm_object: identity } };
        const result = await this.call('POST', API + '?fields=id', { body: canonical(metadata), type: 'application/json' });
        if (result.id !== identity) throw new Error('Создание папки не подтверждено.'); folders = [identity];
      }
      this.folder = folders[0]; this.folderIds = folders; return folders;
    }
    async fetch() {
      this.remote = null;
      const remote = new Map(), plans = [], active = new Set(); let total = 0;
      for (const folder of await this.folders()) {
        for (const m of await this.list(`trashed = false and '${folder}' in parents and appProperties has { key='pm_app' and value='${APP}' }`)) {
          if (!owned(m)) continue;
          const version = m.appProperties.pm_version;
          if (version === undefined) continue;
          if (typeof version !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(version)) throw new Error('Некорректный номер облачной версии.');
          if (this.vaultId && m.appProperties.pm_vault && m.appProperties.pm_vault !== this.vaultId) continue;
          const size = Number(m.size); if (!Number.isSafeInteger(size) || size <= 0 || size > MAX) throw new Error('Недопустимый размер версии Drive.');
          total += size; if (total > 64 * 1024 * 1024 || remote.size >= 1000) throw new Error('История Drive превышает безопасный предел.');
          const identity = id(m.id); active.add(identity);
          plans.push({ m, version, size, identity });
          if (plans.length > 1000) throw new Error('История Drive превышает безопасный предел.');
        }
      }
      let cursor = 0, failure;
      // Four bounded downloads overlap network latency; cached encrypted bytes are
      // reused only while Google's monotonically increasing file revision matches.
      await Promise.all(Array.from({ length: Math.min(4, plans.length) }, async () => {
        while (cursor < plans.length && !failure) {
          const { m, version, size, identity } = plans[cursor++];
          try {
            const revision = typeof m.version === 'string' && /^[0-9]+$/.test(m.version) ? `${m.version}:${size}:${m.md5Checksum || ''}` : null;
            const cached = this.cache.get(identity);
            const blob = revision && cached?.revision === revision ? cached.blob : await this.call('GET', API + '/' + identity + '?alt=media', { binary: true, limit: MAX });
            if (blob.length !== size) throw new Error('Передача версии не завершена.');
            if (this.vaultId && inspect(blob).header.vault_id !== this.vaultId) continue;
            if (remote.has(version) && !equal(remote.get(version), blob)) throw new Error('Разные данные с одним номером облачной версии.');
            remote.set(version, blob);
            if (revision) this.cache.set(identity, { revision, blob }); else this.cache.delete(identity);
          } catch (error) { failure = error; }
        }
      }));
      if (failure) { this.remote = null; throw failure; }
      for (const identity of this.cache.keys()) if (!active.has(identity)) this.cache.delete(identity);
      this.remote = [...remote].map(([id, blob]) => ({ id, blob })); return this.remote;
    }
    async publish(version, blob) {
      if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(version) || !blob.length || blob.length > MAX) throw new Error('Некорректная публикация.');
      const remote = this.remote ?? await this.fetch(), previous = remote.find(v => v.id === version);
      if (previous) { if (!equal(previous.blob, blob)) throw new Error('Облачная версия отличается от локальной очереди.'); return previous.blob; }
      const identity = await this.generateId(), boundary = 'pm_' + crypto.randomUUID().replaceAll('-', '');
      const metadata = { id: identity, name: backupName(this.vaultName), parents: [this.folder], mimeType: 'application/octet-stream', appProperties: { pm_app: APP, pm_object: identity, pm_version: version, ...(this.vaultId ? { pm_vault: this.vaultId } : {}) } };
      const body = new Blob([`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`, canonical(metadata), `\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`, blob, `\r\n--${boundary}--\r\n`]);
      const result = await this.call('POST', 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', { body, type: 'multipart/related; boundary=' + boundary });
      if (result.id !== identity) throw new Error('Публикация Drive не подтверждена.');
      const confirmed = await this.call('GET', API + '/' + identity + '?alt=media', { binary: true, limit: MAX });
      if (!equal(confirmed, blob)) throw new Error('Прочитанные из Drive байты не совпадают с очередью.');
      this.remote.push({ id: version, blob: confirmed }); return confirmed;
    }
    async checkpoints() {
      const result = [];
      for (const folder of await this.folders()) {
        const files = await this.list(`trashed = false and '${folder}' in parents and appProperties has { key='pm_app' and value='${APP}' }`);
        for (const m of files) if (owned(m) && (m.appProperties.pm_checkpoint === '1' || m.appProperties.pm_version)) {
          const size = Number(m.size);
          if (!Number.isSafeInteger(size) || size < 1 || size > 16 * 1024 * 1024) throw new Error('Недопустимый размер копии Drive.');
          result.push({ id: id(m.id), name: m.name, vaultName: nameFromBackup(m.name), vaultId: m.appProperties.pm_vault || null, size, version: m.appProperties.pm_version || null, modifiedAt: m.modifiedTime || '', createdAt: m.createdTime || '' });
        }
      }
      return orderedCopies(result);
    }
    async readCheckpoint(identity) { return this.call('GET', API + '/' + id(identity) + '?alt=media', { binary: true, limit: 16 * 1024 * 1024 }); }
    async checkpoint(vaultId, blob) {
      if (!blob.length || blob.length > 16 * 1024 * 1024) throw new Error('Копия Drive превышает 16 МиБ.');
      await this.folders();
      const identity = await this.generateId(), boundary = 'pm_' + crypto.randomUUID().replaceAll('-', '');
      const metadata = { id: identity, name: backupName(this.vaultName), parents: [this.folder], mimeType: 'application/octet-stream', appProperties: { pm_app: APP, pm_object: identity, pm_checkpoint: '1', pm_vault: vaultId } };
      const body = new Blob([`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`, canonical(metadata), `\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`, blob, `\r\n--${boundary}--\r\n`]);
      const result = await this.call('POST', 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', { body, type: 'multipart/related; boundary=' + boundary });
      if (result.id !== identity || !equal(await this.readCheckpoint(identity), blob)) throw new Error('Drive не подтвердил зашифрованную копию.');
      return identity;
    }
    async deleteVault(vaultId) {
      if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(vaultId)) throw new Error('Некорректный ID хранилища.');
      // Build and validate the complete plan before deleting anything. Copied files
      // lose the object-ID binding and are never part of this plan.
      const copies = await this.checkpoints(), targets = [];
      for (const copy of copies) {
        if (copy.vaultId && copy.vaultId !== vaultId) continue;
        const blob = await this.readCheckpoint(copy.id);
        if (inspect(blob).header.vault_id === vaultId) targets.push(copy.id);
      }
      for (const identity of targets) {
        const current = await this.call('GET', API + '/' + identity + '?fields=id,appProperties');
        if (!owned(current) || (current.appProperties.pm_vault && current.appProperties.pm_vault !== vaultId)) throw new Error('Облачная копия изменилась. Повторите удаление.');
        await this.call('DELETE', API + '/' + identity, { binary: true });
        this.cache.delete(identity);
      }
      this.remote = null;
      return targets.length;
    }
  }

  return { DriveTransport };
})();

// oauth-config.js
const oauthConfigModule = (() => {
  // Public application identifier. OAuth tokens and client secrets never belong here.
  const GOOGLE_WEB_CLIENT_ID = '8811944829-v7id2c1rrcu5qv590mp2h9fn8bfv6sl1.apps.googleusercontent.com';

  return { GOOGLE_WEB_CLIENT_ID };
})();

// sync-schedule.js
const syncScheduleModule = (() => {
  // Elapsed-time scheduling; no publication is triggered by record edits.
  const DEFAULT_SYNC_MINUTES = 5;
  function syncMinutes(settings) { return settings.sync_minutes ?? DEFAULT_SYNC_MINUTES; }
  class SyncSchedule {
    constructor(clock = () => Date.now()) { this.clock = clock; this.reset(DEFAULT_SYNC_MINUTES); }
    reset(minutes) { this.minutes = minutes; this.lastAttempt = this.clock(); }
    due(minutes) {
      if (minutes !== this.minutes) { this.reset(minutes); return false; }
      return minutes > 0 && this.clock() - this.lastAttempt >= minutes * 60000;
    }
  }

  return { DEFAULT_SYNC_MINUTES, syncMinutes, SyncSchedule };
})();

async function startApp() {
  const { bulkEdit } = bulkEntriesModule;
  const { EXTRA_FIELDS, FIELD_LABELS, additionalFields, migrateOldPasswords, splitPasswords, nextPasswordNumber } = additionalFieldsModule;
  const { sortEntries, savedEntryOrder, rememberEntryOrder } = entryOrderModule;
  const { matchesEntry } = searchModule;
  const { suggestionSources, hideSuggestion, SUGGESTION_FIELDS } = suggestionsModule;
  const { CREDENTIAL_FIELDS, FIELD_NAMES, SPACE_MESSAGE, hasSpace, spaceFields, spaceProblems, repairSpaces } = entryReviewModule;
  const { categoryRows, visibleCategoryRows, moveCategory, descendants, validateParents, removeCategory } = categoriesModule;
  const { FIELDS, passwordTitle, defaultGenerator, generate, inspect, validatePassword, charLength, canonical, unb64 } = coreModule;
  const { listVaults, getVault, putVault, forgetVault, saveSnapshot } = vaultRuntimeModule;
  const { legacyVaults, removeLegacy } = legacyModule;
  const { DriveTransport } = driveModule;
  const { loadGoogle, authorize, accessToken, connected, cancelGoogleLogin, initializeGoogleSession, ensureAccessToken, disconnectGoogle, persistentSessionEnabled, latestAndroidRelease, localRequest, cancelLocalGoogleLogin } = vaultRuntimeModule;
  const { GOOGLE_WEB_CLIENT_ID } = oauthConfigModule;
  const { vaultName } = vaultNamesModule;
  const { SyncSchedule, syncMinutes } = syncScheduleModule;
  const { conflicts } = vaultRuntimeModule;
  const { groupCopies, copyTimes, lastOpenedVault, rememberOpenedVault } = cloudBackupsModule;

  const app = document.querySelector('#app'), modal = document.querySelector('#modal');
  const iconPaths = {
    lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"/>',
    vault: '<rect x="3" y="3" width="18" height="18" rx="4"/><circle cx="12" cy="12" r="4"/><path d="m9 9 6 6m0-6-6 6m3-10v3m0 14v3"/>',
    plus: '<path d="M12 5v14M5 12h14"/>', folder: '<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10H3z"/>',
    arrow: '<path d="m9 5 7 7-7 7M16 12H3"/>', back: '<path d="m10 5-7 7 7 7M3 12h18"/>',
    shield: '<path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6z"/><path d="m8 12 3 3 5-6"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/>',
    moon: '<path d="M20 14a8 8 0 0 1-10-10 8 8 0 1 0 10 10z"/>',
    help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 4 2c-1.5 1-1.5 1.5-1.5 3m0 3h.01"/>',
    check: '<path d="m5 12 4 4L19 6"/>', copy: '<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V3H3v13h5"/>',
    download: '<path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/>', eye: '<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12"/><circle cx="12" cy="12" r="3"/>',
    search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>', key: '<circle cx="8" cy="15" r="5"/><path d="m12 11 8-8m-3 3 3 3m-6 0 3 3"/>',
    trash: '<path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/>', settings: '<path fill="currentColor" fill-rule="evenodd" stroke="none" d="M9 2h6l.6 3.3 2.1 1.2 3.2-1.1 3 5.2-2.6 2.2v2.4l2.6 2.2-3 5.2-3.2-1.1-2.1 1.2-.6 3.3H9l-.6-3.3-2.1-1.2-3.2 1.1-3-5.2 2.6-2.2v-2.4L.1 10.6l3-5.2 3.2 1.1 2.1-1.2ZM12 10a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z" transform="translate(2 0) scale(.83)"/>',
    generator: '<path d="M4 7H2v10h2m16-10h2v10h-2M7 10v4m-1.7-3 3.4 2m-3.4 0 3.4-2m3.3-1v4m-1.7-3 3.4 2m-3.4 0 3.4-2m3.3-1v4m-1.7-3 3.4 2m-3.4 0 3.4-2"/>', subfolder: '<path d="M4 10V5h6l3 3h7v2M2 12h20l-2 8H4z"/>',
    chevron: '<path d="m8 9 4-4 4 4m-8 6 4 4 4-4"/>', clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', cloud: '<path d="M6 18a5 5 0 1 1 1-10 6 6 0 0 1 11 2 4 4 0 0 1 0 8z"/>', close: '<path d="m6 6 12 12M6 18 18 6"/>', restore: '<path d="M3 10a9 9 0 1 1 1 8M3 3v7h7M12 7v5l4 2"/>'
  };
  const icon = name => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${iconPaths[name] || iconPaths.vault}</svg>`;
  const categoryDots = depth => depth ? '<span class="category-prefix" aria-hidden="true">' + '•'.repeat(depth) + '</span>' : '';
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const now = () => new Date().toISOString();
  const clone = value => structuredClone(value);
  const state = { view: 'home', recent: [], record: null, token: null, doc: null, create: null, selected: null, category: 'all', entrySort: savedEntryOrder(), query: '', dirty: false, busy: false, generation: 0 };
  let worker, calls = new Map(), toastTimer, clipTimer, copiedPassword, lastActivity = Date.now();
  const androidVault = globalThis.AndroidVault;
  const localMode = globalThis.pmLocalMode === true;
  const platformLabel = localMode ? '????????' : androidVault ? 'Android' : 'Web';
  const APP_VERSION = '2.0.0';
  let updateChecked = false, updateRequest;
  async function checkUpdates(manual = false) {
    if (localMode) return;
    if (updateRequest || (!manual && updateChecked)) return;
    updateChecked = true;
    try {
      updateRequest = latestAndroidRelease();
      const { version } = await updateRequest;
      const current = APP_VERSION.split('.').map(Number), candidate = version.split('.').map(Number);
      const difference = current.map((part, index) => (candidate[index] || 0) - part).find(delta => delta !== 0);
      if (difference > 0) toast('Доступна версия ' + version + '. Откройте «Версии приложения» в настройках.');
      else if (manual) toast('Установлена последняя версия ' + APP_VERSION);
    } catch (failure) {
      if (manual) throw failure;
    } finally { updateRequest = null; }
  }
  let startupChecks;
  function refreshStartupBadge() {
    document.querySelector('#startup-sync').hidden = !startupChecks ||
      startupChecks.token !== state.token || state.view !== 'workspace' ||
      !(startupChecks.updates || startupChecks.cloud);
  }
  function startVaultChecks() {
    const checks = {
      token: state.token,
      updates: !!androidVault && state.doc.settings.check_updates !== false && (!updateChecked || !!updateRequest),
      cloud: !!state.record?.drive && connected()
    };
    startupChecks = checks;
    refreshStartupBadge();
    if (checks.cloud) remoteCheckPending = true;
    if (checks.updates) {
      const pending = updateRequest || checkUpdates();
      void pending.catch(() => {}).finally(() => {
        checks.updates = false;
        refreshStartupBadge();
      });
    }
  }
  let syncJob, uiIdle = Promise.resolve(), suggestionPopup;
  let remoteCheckPending = false, remoteCheckDeclined = false;
  let driveController, driveIdentity, cloudCopies = [], oldVaults = [], oauthPending = false;
  const syncSchedule = new SyncSchedule();
  const collapsedCategories = new Set();
  let draggedCategory = null;
  const selectedEntries = new Set();
  let selectionAnchor = null;
  let generatorOptions = { ...defaultGenerator };
  const driveCache = new Map();
  async function stopDrive() { driveController?.abort(); await disconnectGoogle(); driveIdentity = null; driveCache.clear(); }
  function pauseDrive() { driveController?.abort(); cancelGoogleLogin(); if (oauthPending && localMode) void cancelLocalGoogleLogin().catch(() => {}); }
  async function driveTransport() {
    await ensureAccessToken();
    driveController = new AbortController();
    return new DriveTransport(accessToken(), { signal: driveController.signal, folder: state.record?.drive?.folder || null, cache: driveCache, vaultId: state.record?.blob ? inspect(state.record.blob).header.vault_id : null, vaultName: state.doc?.settings.vault_name || state.record?.name || 'Main' });
  }

  function startWorker() {
    if (worker) return;
    worker = new Worker(import.meta.url, { type: 'module' });
    worker.onmessage = ({ data }) => { const call = calls.get(data.id); if (!call) return; calls.delete(data.id); data.error ? call.reject(new Error(data.error)) : call.resolve(data.result); };
    worker.onerror = () => { for (const call of calls.values()) call.reject(new Error('Не удалось запустить шифрование. Перезагрузите страницу.')); calls.clear(); };
  }
  function rpc(operation, args) { startWorker(); return new Promise((resolve, reject) => { const id = crypto.randomUUID(); calls.set(id, { resolve, reject }); worker.postMessage({ id, operation, args }); }); }
  function stopWorker() { worker?.terminate(); worker = null; for (const call of calls.values()) call.reject(new Error('Хранилище заблокировано.')); calls.clear(); }
  function toast(message, persistent = false) { const node = document.querySelector('#toast'); node.textContent = message; node.classList.toggle('success', ['Синхронизация выполнена!', 'Установлена последняя версия'].some(text => message.startsWith(text))); node.hidden = false; clearTimeout(toastTimer); if (!persistent) toastTimer = setTimeout(() => { node.hidden = true; node.textContent = ''; }, 6500); }
  function error(message) { toast(message); const node = document.querySelector('#form-error'); if (node) { node.textContent = message; node.setAttribute('role', 'alert'); } else toast(message); }
  function setBusy(value) { state.busy = value; document.body.classList.toggle('busy', value); document.body.setAttribute('aria-busy', String(value)); }
  async function withUiLock(action) {
    let release;
    uiIdle = new Promise(resolve => { release = resolve; });
    try { setBusy(true); return await action(); }
    finally { setBusy(false); release(); if (state.lockRequested && state.token) { state.lockRequested = false; void safe(lock); } }
  }
  async function safe(action) {
    if (state.busy) return;
    try { await withUiLock(action); }
    catch (failure) { if (failure?.name !== 'AbortError') error(failure instanceof Error ? failure.message : 'Не удалось выполнить действие.'); }
  }
  function download(bytes, name, mime = 'application/octet-stream') {
    if (androidVault) {
      androidVault.exportFile(btoa(Array.from(bytes, v => String.fromCharCode(v)).join('')), name);
      return;
    }

    const url = URL.createObjectURL(new Blob([bytes], { type: mime })), a = document.createElement('a');
    a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function filename(name) { return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').slice(0, 100) || 'vault'; }
  async function refreshRecent() {
    state.recent = (await listVaults()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    try { oldVaults = await legacyVaults(); }
    catch { oldVaults = []; toast('Прежние хранилища браузера недоступны. Для их экспорта разрешите доступ к данным сайта. Файловый режим доступен.'); }
  }
  function initials(name) { return [...name.trim()].slice(0, 1).join('').toUpperCase() || 'Х'; }
  function savedStatus() { return state.record?.cloudPending ? 'Есть изменения, не отправленные в Drive' : state.record?.drive ? 'Зашифрованная копия в Google Drive' : state.record?.filePending ? 'Сохранено на телефоне' : 'Сохранено на телефоне'; }
  const helpButton = `<button class="icon-button quiet" data-action="help" aria-label="Как это работает">${icon('help')}</button>`;
  function brand() { return '<div class="brand"><img src="./icon.svg" alt=""><div>Password Manager<small>ЛИЧНОЕ ПРОСТРАНСТВО</small></div></div>'; }
  function sidebar() {
    return `<aside class="sidebar">${brand()}<div class="sidebar-heading"><span class="kicker">Хранилища</span><button class="icon-button quiet small" data-action="new" aria-label="Добавить хранилище">${icon('plus')}</button></div><nav class="vault-list" aria-label="Ваши хранилища">${state.recent.map(v => `<div class="vault-item"><button class="vault-link ${state.record?.id === v.id ? 'active' : ''}" data-action="open-recent" data-id="${esc(v.id)}"><span class="vault-initial">${esc(initials(v.name))}</span><span><span class="vault-name">${esc(v.name)}</span><small>${v.fileHandle ? 'Файл на устройстве' : 'На этом устройстве'}</small></span></button><button class="danger vault-delete" data-action="delete-vault" data-id="${esc(v.id)}" aria-label="Удалить хранилище ${esc(v.name)}">${icon('trash')}</button></div>`).join('')}</nav>${!state.recent.length ? '<p class="sidebar-empty">Здесь появятся ваши хранилища.<br>Начнём с первого?</p>' : ''}<div class="side-bottom"><div class="footer-actions"><button class="icon-button quiet" data-action="theme" aria-label="Переключить тему">${icon(document.documentElement.dataset.theme === 'dark' ? 'sun' : 'moon')}</button><span class="version">Android · ${APP_VERSION}</span>${helpButton}</div><p class="side-note">${icon('shield')}Шифрование на вашем устройстве.<br>Мастер-пароль остаётся у вас.</p></div></aside>`;
  }
  function shell(content, page = 'Хранилища') {
    app.innerHTML = `<div class="layout">${sidebar()}<main class="main"><header class="topbar"><div class="breadcrumb">${icon('vault')}<span>Ваше пространство</span><span>/</span><span>${esc(page)}</span></div><div class="top-status"><span class="status-dot"></span>Локальное шифрование</div></header>${content}<footer class="bottom-line"><span>Ваши пароли. Только ваш доступ.</span><span>Argon2id · AES-256-GCM</span></footer></main></div>`;

  }
  function home() {
    state.view = 'home'; state.create = null;
    document.title = 'Password Manager — Хранилища';
    shell(`<section class="welcome"><div class="welcome-mark">${icon('vault')}</div><h1>Пространство для ваших паролей</h1><p class="intro">Всё важное — в одном защищённом месте.<br>Создайте новое хранилище или откройте существующее.</p><div class="choices"><div class="choice"><div class="choice-leading">${icon('plus')}<div><h3>Создать новое хранилище</h3><p>Начните с чистого листа. Выберите имя и место<br class="desktop-break"> для вашего зашифрованного хранилища.</p></div></div><button class="primary" data-action="new">Создать</button></div><div class="choice"><div class="choice-leading">${icon('folder')}<div><h3>Открыть хранилище</h3><p>Уже есть файл? Откройте хранилище .pmvault,<br class="desktop-break"> в том числе из Windows-приложения.</p></div></div><button class="secondary" data-action="import">Открыть</button></div></div>${state.recent.length ? `<div class="mobile-recents"><p class="kicker">На этом устройстве</p>${state.recent.map(v => `<button class="vault-link" data-action="open-recent" data-id="${esc(v.id)}"><span class="vault-initial">${esc(initials(v.name))}</span><span class="vault-name">${esc(v.name)}</span>${icon('lock')}</button><button class="danger secondary" data-action="delete-vault" data-id="${esc(v.id)}">Удалить хранилище</button>`).join('')}</div>` : ''}<div class="choice"><div class="choice-leading">${icon('cloud')}<div><h3>Открыть из Google Drive</h3><p>Подключите Google и выберите существующее хранилище. Создавать новое не требуется.</p></div></div><button class="secondary" data-action="drive-start">${connected() ? 'Открыть Google Drive' : 'Подключить Google Drive'}</button></div>${oldVaults.length ? `<div class="notice"><strong>Прежние хранилища браузера</strong><p>Скачайте копии перед удалением. Новые данные сюда не записываются.</p>${oldVaults.map((v,n) => `<div class="backup-row"><span>${esc(v.name)}</span><button data-action="legacy-export" data-index="${n}">Скачать</button><button class="danger" data-action="legacy-delete" data-index="${n}">Удалить</button></div>`).join('')}</div>` : ''}<p class="welcome-foot">${icon('lock')}Мастер-пароль не передаётся на сервер</p></section>`);
  }
  function steps(current) { return `<div class="steps"><${current === 1 ? 'b' : 'span'}>01 Хранилище</${current === 1 ? 'b' : 'span'}><i class="step-line"></i><${current === 2 ? 'b' : 'span'}>02 Защита</${current === 2 ? 'b' : 'span'}><i class="step-line"></i><${current === 3 ? 'b' : 'span'}>03 Восстановление</${current === 3 ? 'b' : 'span'}></div>`; }
  function wizardHeader(step, title, intro) { return `<section class="wizard"><button class="back" data-action="wizard-back">${icon('back')}Назад</button>${steps(step)}<h1>${title}</h1><p class="intro">${intro}</p>`; }
  function newVault() {
    if (!state.create) state.create = { name: '', location: 'memory', directory: null, step: 1 };
    state.view = 'create'; state.create.step = 1;
    shell(`${wizardHeader(1, 'Создать новое хранилище', 'Создайте новое хранилище, откройте существующий файл или подключите Google Drive и выберите облачную копию.')}<form id="create-location" class="form"><div class="field"><label for="vault-name">Название хранилища</label><input id="vault-name" name="name" placeholder="Например, Main" value="${esc(state.create.name)}" maxlength="100" autocomplete="off" required><small>Хранилище автоматически сохраняется на этом телефоне в зашифрованном виде.</small></div><p id="form-error" class="form-error"></p><div class="wizard-actions"><button type="button" class="secondary" data-action="import">Открыть существующее</button><button type="button" class="secondary" data-action="drive-start">Подключить Google Drive</button><button class="primary" type="submit">Продолжить${icon('arrow')}</button></div></form></section>`, 'Новое хранилище');
    document.querySelector('#vault-name').focus();
  }
  function protection() {
    state.view = 'create'; state.create.step = 2;
    shell(`${wizardHeader(2, 'Защитите ваше хранилище', `Придумайте мастер-пароль для «${esc(state.create.name)}». Он понадобится для каждого открытия.`)}<form id="create-password" class="form"><div class="field"><label for="master-password">Мастер-пароль</label><div class="password-input"><input id="master-password" name="password" type="password" placeholder="Не менее 8 символов" autocomplete="new-password" required><button type="button" class="icon-button quiet" data-action="reveal" data-target="master-password" aria-label="Показать мастер-пароль">${icon('eye')}</button></div><small>От 8 до 128 символов. Можно использовать пробелы и кириллицу.</small></div><div class="field"><label for="master-repeat">Повторите мастер-пароль</label><input id="master-repeat" name="repeat" type="password" placeholder="Введите пароль ещё раз" autocomplete="new-password" required></div><div class="password-hint">${icon('shield')}Шифрование происходит на этом телефоне.</div><p id="form-error" class="form-error"></p><div class="wizard-actions"><span class="hint">Шаг 2 из 3</span><button class="primary" type="submit">Продолжить${icon('arrow')}</button></div></form></section>`, 'Защита');
    document.querySelector('#master-password').focus();
  }
  function recovery() {
    state.create.step = 3;
    shell(`${wizardHeader(3, 'Ваш запасной ключ', 'Если вы забудете мастер-пароль, этот ключ поможет вернуть доступ. Сохраните его отдельно от хранилища.')}<div class="recovery-key" id="recovery-key" aria-label="Ключ восстановления">${esc(state.create.recovery)}</div><div class="inline-actions"><button data-action="copy-recovery">${icon('copy')}Копировать</button><button data-action="save-recovery">${icon('download')}Сохранить ключ</button></div><label class="confirmation"><input id="recovery-confirm" type="checkbox"><span>Я сохранил(а) ключ восстановления в отдельном безопасном месте.</span></label><p id="form-error" class="form-error"></p><div class="wizard-actions"><span class="hint">Шаг 3 из 3</span><button id="finish-create" class="primary" data-action="finish-create" disabled>Создать хранилище${icon('arrow')}</button></div></section>`, 'Восстановление');
  }
  function unlockScreen(record, mode = 'master') {
    state.record = record; state.view = 'unlock'; state.recoveryMode = mode === 'recovery';
    shell(`<section class="lock-card"><div class="welcome-mark">${icon('lock')}</div><h1>${esc(record.name)}</h1><p class="intro">${mode === 'recovery' ? 'Введите ключ восстановления и задайте новый мастер-пароль.' : 'Ваше хранилище заблокировано.<br>Введите мастер-пароль, чтобы продолжить.'}</p><form id="unlock-form" class="form"><div class="field"><label for="unlock-secret">${mode === 'recovery' ? 'Ключ восстановления' : 'Мастер-пароль'}</label><div class="password-input"><input id="unlock-secret" type="password" autocomplete="${mode === 'recovery' ? 'off' : 'current-password'}" placeholder="${mode === 'recovery' ? '52 символа ключа' : 'Введите мастер-пароль'}" required><button type="button" class="icon-button quiet" data-action="reveal" data-target="unlock-secret" aria-label="Показать секрет">${icon('eye')}</button></div></div>${mode === 'recovery' ? '<div class="field"><label for="recovery-password">Новый мастер-пароль</label><input id="recovery-password" type="password" autocomplete="new-password" placeholder="От 8 до 128 символов" required></div><div class="field"><label for="recovery-repeat">Повторите новый пароль</label><input id="recovery-repeat" type="password" autocomplete="new-password" required></div>' : ''}<p id="form-error" class="form-error"></p><button class="primary" type="submit">${mode === 'recovery' ? 'Восстановить доступ' : 'Разблокировать'}</button></form><button class="quiet" data-action="${mode === 'recovery' ? 'unlock-normal' : 'unlock-recovery'}">${mode === 'recovery' ? 'Вернуться к мастер-паролю' : 'Забыли мастер-пароль?'}</button><div><button class="quiet" data-action="home">Все хранилища</button></div></section>`, mode === 'recovery' ? 'Восстановление' : 'Хранилище заблокировано');
    document.querySelector('#unlock-secret').focus();
  }
  async function pickLocalVault() {
    const response = await localRequest('/file/pick');
    if (response.status === 204) return;
    const name = decodeURIComponent(response.headers.get('X-PM-Name')).replace(/\.pmvault$/i, '');
    const blob = new Uint8Array(await response.arrayBuffer());
    inspect(blob);
    await openRecord({ id: crypto.randomUUID(), name, blob, backups: [], updatedAt: now(),
      localFile: response.headers.get('X-PM-File'), fileHash: await hash(blob), filePending: false });
  }
  async function writeLocalVault(record, blob) {
    const fileHash = await hash(blob);
    await localRequest('/file/save', { blob, file: record.localFile, previousHash: record.fileHash });
    return { ...record, fileHash, filePending: false };
  }
  async function flushFile(record) {
    if (!record.fileHandle || !record.filePending) return record;
    try {
      const permission = await record.fileHandle.queryPermission({ mode: 'readwrite' });
      if (permission !== 'granted') return record;
      const current = new Uint8Array(await (await record.fileHandle.getFile()).arrayBuffer());
      if (record.fileHash && await hash(current) !== record.fileHash) { toast('Файл изменён другой программой. Изменения только в памяти вкладки; скачайте отдельную копию.'); return record; }
      if (!record.fileHash && current.byteLength) { toast('Файл уже содержит данные. Скачайте отдельную копию.'); return record; }
      const stream = await record.fileHandle.createWritable({ mode: 'exclusive' });
      try { await stream.write(record.blob); await stream.close(); } catch (e) { await stream.abort().catch(() => {}); throw e; }
      const updated = { ...record, fileHash: await hash(record.blob), filePending: false }; return await putVault(updated);
    } catch { toast('Файл не удалось обновить. Изменения только в памяти вкладки — скачайте копию перед закрытием.'); return record; }
  }
  async function hash(bytes) { return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(v => v.toString(16).padStart(2, '0')).join(''); }
  async function persist(document, metadataOnly = false) {
    const token = state.token, generation = state.generation;
    migrateOldPasswords(document);
    const staged = await rpc('update', { token, document });
    try {
      const record = state.record.localFile ? await writeLocalVault(state.record, staged.blob) : state.record;
      const saved = await saveSnapshot(record, staged.blob, metadataOnly);
      await rpc('commit', { token, stage: staged.stage });
      if (generation !== state.generation) return;
      state.record = await flushFile(saved); state.doc = staged.document;
      if (state.record.drive) state.record = await putVault({ ...state.record, cloudPending: true });
      
    } catch (e) { if (worker) await rpc('discard', { token }).catch(() => {}); throw e; }
  }
  async function finishCreate() {
    if (!document.querySelector('#recovery-confirm').checked) throw new Error('Сначала подтвердите сохранение ключа.');
    const c = state.create, encoded = await rpc('encode', { token: c.token });
    let fileHandle;
    if (c.directory) {
      const name = filename(c.name) + '.pmvault';
      try { await c.directory.getFileHandle(name); throw new Error('В выбранной папке уже есть файл с таким именем. Измените имя хранилища.'); }
      catch (e) { if (e.name !== 'NotFoundError') throw e; }
      fileHandle = await c.directory.getFileHandle(name, { create: true });
    }
    const record = { id: crypto.randomUUID(), name: c.name, blob: encoded.blob, backups: [], updatedAt: now(), fileHandle: fileHandle || null, filePending: true, drive: null, memoryOnly: !fileHandle };
    const saved = await putVault(record);
    state.record = await flushFile(saved); state.doc = encoded.document; state.token = c.token; state.create = null; state.dirty = false;
    syncSchedule.reset(syncMinutes(state.doc.settings));
    await refreshRecent(); workspace();
    remoteCheckPending = true; remoteCheckDeclined = false;
    rememberOpenedVault(inspect(state.record.blob).header.vault_id);
    toast('Хранилище создано и сохранено на телефоне');
  }
  function entryInView(entry, view, categories) {
    if (view === 'trash') return !!entry.deleted_at;
    if (entry.deleted_at) return false;
    if (view === 'all') return entry.entry_type !== 'password';
    if (view === 'none') return entry.category === null && entry.entry_type !== 'password';
    if (view === 'other-passwords') return entry.entry_type === 'password';
    return categories.has(entry.category);
  }
  function visibleEntries() {
    const categories = descendants(state.doc, state.category);
    return sortEntries(Object.values(state.doc.entries).filter(entry =>
      entryInView(entry, state.category, categories) && matchesEntry(entry, state.query)), state.entrySort, state.doc);
  }
  function otherPasswordsLink() {
    return `<button class="nav-link ${state.category === 'other-passwords' ? 'active' : ''}" data-action="filter" data-id="other-passwords" title="Прочие пароли"><span class="asterisk" aria-hidden="true">*</span><span>Прочие пароли</span></button>`;
  }
  function workspaceSidebar() {
    const doc = state.doc, active = Object.values(doc.entries).filter(e => entryInView(e, 'all')).length, trash = Object.values(doc.entries).filter(e => e.deleted_at).length;
    return `<aside class="sidebar" id="workspace-navigation" aria-label="Навигация хранилища"><button class="mobile-nav-close icon-button" data-action="mobile-nav-close" aria-label="Закрыть меню">${icon('close')}</button>${brand()}<button class="vault-switch" data-action="switch-vault">${icon('vault')}<div><strong>${esc(state.record.name)}</strong><small>${state.record.drive ? 'Google Drive' : 'На телефоне'}</small></div>${icon('chevron')}</button><nav aria-label="Разделы хранилища"><button class="nav-link ${state.category === 'all' ? 'active' : ''}" data-action="filter" data-id="all" title="Все пароли">${icon('key')}<span>Все пароли</span><span class="count">${active}</span></button><button class="nav-link ${state.category === 'none' ? 'active' : ''}" data-action="filter" data-id="none" title="Без категории">${icon('folder')}<span>Без категории</span></button>${otherPasswordsLink()}<div class="section-caption"><span>Категории</span><button class="icon-button quiet small" data-action="add-category" aria-label="Создать категорию">${icon('plus')}</button></div>${visibleCategoryRows(doc, collapsedCategories).map(({id, name, depth, path, hasChildren, collapsed}) => `<div class="category-row" draggable="true" data-category-id="${esc(id)}" data-category-depth="${depth}"><button class="nav-link ${state.category === id ? 'active' : ''}" data-action="filter" data-id="${esc(id)}" title="${esc(path)}"><span class="category-symbol" data-category-color="${esc(doc.settings.category_colors?.[id] || state.doc.settings.accent_color || '#8864cb')}">${categoryDots(depth)}${icon(depth ? 'subfolder' : 'folder')}</span><span>${esc(name)}</span></button>${hasChildren ? `<button class="icon-button quiet small category-toggle" data-action="toggle-category" data-id="${esc(id)}" aria-expanded="${!collapsed}" aria-label="${collapsed ? 'Развернуть' : 'Свернуть'} подкатегории ${esc(name)}">${collapsed ? '▸' : '▾'}</button>` : ''}<button class="icon-button quiet small" data-action="manage-category" data-id="${esc(id)}" aria-label="Изменить категорию ${esc(name)}">${icon('settings')}</button></div>`).join('')}<button class="nav-link ${state.category === 'trash' ? 'active' : ''}" data-action="filter" data-id="trash" title="Корзина">${icon('trash')}<span>Корзина</span><span class="count">${trash}</span></button></nav><div class="side-bottom"><button class="nav-link" data-action="generator" title="Генератор">${icon('generator')}<span>Генератор паролей</span></button><button class="nav-link" data-action="settings" title="Настройки">${icon('settings')}<span>Настройки</span></button><div class="footer-actions"><button class="icon-button quiet" data-action="theme" aria-label="Переключить тему">${icon('sun')}</button><span class="version">Android · ${APP_VERSION}</span><button class="icon-button quiet" data-action="lock" data-allow-busy aria-label="Заблокировать хранилище">${icon('lock')}</button></div></div></aside>`;
  }
  function recordList() {
    const entries = visibleEntries();
    const visible = new Set(entries.map(entry => entry.id));
    for (const id of selectedEntries) if (!visible.has(id)) selectedEntries.delete(id);
    return entries.length ? entries.map(e => {
      const category = e.entry_type === 'password' && !e.category ? 'Прочие пароли' : state.doc.categories[e.category] || 'Без категории';
      const color = e.color || (e.category ? state.doc.settings.category_colors?.[e.category] || state.doc.settings.accent_color || '#8864cb' : '');
      return `<button class="record ${e.id === state.selected ? 'active' : ''} ${selectedEntries.has(e.id) ? 'selected' : ''}" data-action="select-entry" data-id="${esc(e.id)}"><span class="record-badge">${e.entry_type === 'password' ? '*' : esc(initials(e.title))}</span><span><strong ${color ? `data-entry-color="${esc(color)}"` : ''}>${esc(e.title)}</strong><small>${esc(e.username || e.email || e.site || 'Без логина')}</small>${state.category === 'all' ? `<small class="record-category">${esc(category)}</small>` : ''}</span></button>`;
    }).join('') : `<div class="empty-state"><p>${state.query ? 'Ничего не найдено.<br>Попробуйте другой запрос.' : state.category === 'trash' ? 'В корзине пока пусто.' : 'Здесь пока нет записей.'}</p></div>`;
  }
  function applyEntryColors() {
    document.querySelectorAll('[data-entry-color]').forEach(node => { node.style.color = node.dataset.entryColor; });
  }
  function applyAppearance() {
    const settings = state.doc?.settings || {theme:'system'};
    document.documentElement.dataset.theme = settings.theme === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : settings.theme;
    const accent = settings.accent_color || '#8864cb';
    const style = document.documentElement.style;
    style.setProperty('--accent', accent);
    style.setProperty('--accent-hover', `color-mix(in srgb, ${accent} 80%, var(--text))`);
    style.setProperty('--hover', `color-mix(in srgb, ${accent} 18%, var(--bg))`);
    const rgb = accent.slice(1).match(/../g).map(value => parseInt(value, 16));
    style.setProperty('--accent-ink', rgb[0]*.299 + rgb[1]*.587 + rgb[2]*.114 < 153 ? '#fff' : '#17171b');
  }
  let mobileNavOrigin;
  function setMobileNav(open) {
    const workspace = document.querySelector('.workspace');
    if (!workspace) return;
    const sidebar = workspace.querySelector('.sidebar');
    workspace.classList.toggle('nav-open', open);
    workspace.querySelector('.mobile-nav-toggle')?.setAttribute('aria-expanded', String(open));
    if (open) { mobileNavOrigin = document.activeElement; sidebar.querySelector('button')?.focus(); }
    else mobileNavOrigin?.focus();
    const phone = matchMedia('(max-width: 760px)').matches;
    sidebar.inert = phone && !open;
    workspace.querySelector('.entry-column').inert = phone && open;
    workspace.querySelector('.record-editor').inert = phone && open;
  }
  document.addEventListener('keydown', event => {
    const sidebar = document.querySelector('.workspace.nav-open .sidebar');
    if (!sidebar) return;
    if (event.key === 'Escape') { event.preventDefault(); setMobileNav(false); }
    if (event.key === 'Tab') {
      const buttons = [...sidebar.querySelectorAll('button:not(:disabled),a[href]')].filter(node => node.getClientRects().length);
      const first = buttons[0], last = buttons.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
  });
  matchMedia('(max-width: 760px)').addEventListener('change', () => setMobileNav(false));
  function phoneDashboard() {
    const entries = Object.values(state.doc.entries);
    const tiles = [
      ['all', 'Все пароли', 'key', 'blue'],
      ['none', 'Без категории', 'folder', 'green'],
      ['other-passwords', 'Прочие пароли', 'shield', 'yellow'],
      ['trash', 'Удалённые', 'trash', 'orange'],
      ...categoryRows(state.doc).map(c => [c.id, c.name, c.depth ? 'subfolder' : 'folder', 'purple', c.depth])
    ].map(([id, label, glyph, color, depth]) => {
      const categories = descendants(state.doc, id);
      return [id, label, glyph, entries.filter(e => entryInView(e, id, categories)).length, color, depth];
    });
    return `<section class="phone-dashboard" aria-label="Категории паролей"><div class="phone-heading"><h1>Пароли</h1><button class="icon-button quiet" data-action="settings" aria-label="Настройки">${icon('settings')}</button></div><p class="phone-vault">${esc(state.record.name)}</p><div class="password-tiles">${tiles.map(([id,label,glyph,count,color,depth]) => `<button class="password-tile ${color}" data-action="filter" data-id="${esc(id)}"><span class="tile-symbol">${categoryDots(depth)}<span class="tile-icon">${icon(glyph)}</span></span><span class="tile-count">${count}</span><strong>${esc(label)}</strong></button>`).join('')}</div><div class="phone-tools"><button class="quiet" data-action="generator">${icon('generator')} Генератор</button><button class="quiet" data-action="drive-settings">${icon('cloud')} Google Drive</button></div></section>`;
  }
  let phoneHome = true;
  function workspace() {
    applyAppearance();
    const opening = state.view !== 'workspace';
    state.view = 'workspace'; document.title = state.record.name + ' — Password Manager';
    app.innerHTML = `<div class="workspace ${phoneHome ? 'phone-home' : 'phone-list'} ${state.selected || state.editingNew ? 'show-editor' : ''}">${workspaceSidebar()}<button class="mobile-nav-backdrop" data-action="mobile-nav-close" aria-label="Закрыть меню" tabindex="-1"></button><section class="entry-column">${phoneDashboard()}<div class="entry-toolbar"><div class="entry-toolbar-top"><button class="mobile-nav-toggle icon-button" data-action="mobile-nav" aria-label="Открыть меню" aria-controls="workspace-navigation" aria-expanded="false">☰</button><button class="phone-back quiet" data-action="phone-home" aria-label="Все категории">${icon('back')} Категории</button><h2>${state.category === 'trash' ? 'Корзина' : 'Записи'}</h2>${listActions()}<button class="icon-button quiet list-lock" data-action="lock" data-allow-busy aria-label="Заблокировать">${icon('lock')}</button></div><div class="search-wrap">${icon('search')}<input id="search" class="search" type="search" value="${esc(state.query)}" placeholder="Поиск по хранилищу" aria-label="Поиск по хранилищу"></div><label class="entry-sort-label" for="entry-sort">Сортировка<select id="entry-sort"><option value="title" ${state.entrySort === 'title' ? 'selected' : ''}>По алфавиту (А–Я)</option><option value="updated" ${state.entrySort === 'updated' ? 'selected' : ''}>По изменению (сначала новые)</option><option value="category" ${state.entrySort === 'category' ? 'selected' : ''}>По категориям</option></select></label></div><div class="records" id="records">${recordList()}</div><div class="list-foot" id="list-foot">${visibleEntries().length} записей · Зашифровано на устройстве</div></section><main class="record-editor" id="record-editor"></main></div>`;
    document.querySelectorAll('[data-category-color]').forEach(node => { node.style.color = node.dataset.categoryColor; });
    applyEntryColors();
    renderEditor();
    setMobileNav(false);
    if (opening) startVaultChecks();
  }

  function refreshSelectionList() {
    document.querySelector('#records').innerHTML = recordList(); applyEntryColors();
    document.querySelector('#list-foot').textContent = selectedEntries.size ? `Выбрано записей: ${selectedEntries.size}` : `${visibleEntries().length} записей · Зашифровано на устройстве`;
  }
  async function selectRecords(node, ctrl, shift) {
    const id = node.dataset.id, rows = visibleEntries().map(entry => entry.id);
    if (shift && selectionAnchor && rows.includes(selectionAnchor)) {
      if (!ctrl) selectedEntries.clear();
      const a = rows.indexOf(selectionAnchor), b = rows.indexOf(id);
      for (const value of rows.slice(Math.min(a,b), Math.max(a,b) + 1)) selectedEntries.add(value);
      refreshSelectionList(); return;
    }
    if (ctrl) {
      if (selectedEntries.has(id)) selectedEntries.delete(id); else selectedEntries.add(id);
      selectionAnchor = id; refreshSelectionList(); return;
    }
    if (!await confirmLeave()) return;
    selectedEntries.clear(); selectedEntries.add(id); selectionAnchor = id;
    state.selected = id; state.editingEntry = false; state.editingNew = false; state.dirty = false; workspace();
  }
  document.addEventListener('contextmenu', event => {
    const row = event.target.closest('.record[data-id]'); if (!row || state.busy) return;
    event.preventDefault(); document.querySelector('#record-context-menu')?.remove();
    if (!selectedEntries.has(row.dataset.id)) { selectedEntries.clear(); selectedEntries.add(row.dataset.id); selectionAnchor = row.dataset.id; refreshSelectionList(); }
    const menu = document.createElement('div'); menu.id = 'record-context-menu'; menu.className = 'record-context-menu'; menu.setAttribute('role','menu');
    menu.innerHTML = `<small>Выбрано записей: ${selectedEntries.size}</small><button data-action="bulk-color">Изменить цвет…</button><button data-action="bulk-reset-color">Цвет по категории</button><button data-action="bulk-category">Изменить категорию…</button><button class="danger" data-action="bulk-delete">Удалить пароли</button>`;
    document.body.append(menu); menu.style.left = Math.max(8, Math.min(event.clientX, innerWidth - menu.offsetWidth - 8)) + 'px'; menu.style.top = Math.max(8, Math.min(event.clientY, innerHeight - menu.offsetHeight - 8)) + 'px';
  });
  async function prepareBulk() {
    const ids = [...selectedEntries].filter(id => state.doc.entries[id]);
    if (!ids.length || !await confirmLeave()) return false;
    state.bulkIds = ids; return true;
  }
  function bulkDialog(field) {
    const input = field === 'color' ? `<input id="bulk-value" type="color" value="${esc(state.doc.settings.accent_color || '#8864cb')}">` : `<select id="bulk-value"><option value="">Без категории</option>${categoryRows(state.doc).map(row => `<option value="${esc(row.id)}">${esc(row.path)}</option>`).join('')}</select>`;
    showModal(field === 'color' ? 'Цвет выбранных записей' : 'Категория выбранных записей', `<form id="bulk-form" data-field="${field}"><p>Выбрано записей: ${state.bulkIds.length}</p><div class="field">${input}</div><button class="primary" type="submit">Применить</button></form>`);
  }
  async function saveBulk(field, value) {
    const next = clone(state.doc); bulkEdit(next, state.bulkIds, field, value); await persist(next); state.dirty = false; workspace();
  }
  async function deleteSelectedRecords() {
    if (!await prepareBulk()) return;
    const ids = state.bulkIds, permanent = ids.every(id => state.doc.entries[id].deleted_at);
    if (await ask('Удаление записей', permanent ? `Удалить выбранные записи (${ids.length}) навсегда?` : `Переместить выбранные пароли (${ids.length}) в корзину?`, [{value:'cancel',label:'Отмена'},{value:'delete',label:'Удалить',primary:true}]) !== 'delete') return;
    const next = clone(state.doc), timestamp = now();
    for (const id of ids) {
      if (permanent) { delete next.entries[id]; next.tombstones[id] = timestamp; }
      else { next.entries[id].deleted_at = timestamp; next.entries[id].updated_at = timestamp; }
      delete next.drafts[id];
    }
    await persist(next); state.selected = null; state.editingEntry = false; state.editingNew = false; state.dirty = false; selectedEntries.clear(); workspace();
  }

  function listActions() {
    if (state.category !== 'trash') return `${state.category === 'other-passwords' ? '<button class="quiet small" data-action="paste-passwords">Вставить пароли с буфера обмена</button>' : ''}<button class="icon-button quiet" data-action="new-entry" aria-label="Новая запись">${icon('plus')}</button>`;
    const count = Object.values(state.doc.entries).filter(entry => entry.deleted_at).length;
    return `<button class="danger secondary small" data-action="empty-trash" ${count ? '' : 'disabled'}>Очистить корзину</button>`;
  }
  function renderEditor(draft) {
    clearSuggestionPopup();
    const target = document.querySelector('#record-editor'); if (!target) return;
    const entry = draft || state.doc.entries[state.selected];
    if (!entry && !state.editingNew) { target.innerHTML = `<div class="editor-top"><span>${icon('lock')} Личное хранилище</span><div class="editor-actions"><button class="icon-button quiet" data-action="lock" data-allow-busy aria-label="Заблокировать">${icon('lock')}</button><button class="icon-button quiet" data-action="export" aria-label="Скачать зашифрованную копию">${icon('download')}</button></div></div><div class="empty-state">${icon('key')}<h2>Всё начинается с одной записи</h2><p>Сохраните первый аккаунт.<br>Название, логин и пароль — всё будет<br>зашифровано на вашем устройстве.</p><button class="primary" data-action="new-entry">Добавить запись</button></div>`; return; }
    const values = entry || Object.fromEntries([...FIELDS.map(f => [f, '']), ['category', Object.hasOwn(state.doc.categories, state.category) ? state.category : null]]);
    const viewing = !!entry && !state.editingEntry;
    const passwordOnly = entry ? entry.entry_type === 'password' : state.category === 'other-passwords';
    const extra = additionalFields(values);
    const advanced = !!values.allow_spaces || !!values.second_password || Object.values(extra).some(items => items.length);
    const editable = !viewing && !entry?.deleted_at;
    const field = (key, value, index = null) => {
      const secret = ['password', 'second_password'].includes(key);
      const id = index === null ? `entry-${key}` : `entry-${key}-${index}`;
      const label = FIELD_LABELS[key] + (index === null ? '' : ` №${index + 2}`);
      return `<div class="field ${key === 'second_password' || index !== null ? 'advanced-field' : ''}" ${!advanced && (key === 'second_password' || index !== null) ? 'hidden' : ''}><label for="${id}">${label}${index !== null && editable ? `<button type="button" class="remove-field" data-action="remove-field" aria-label="Удалить дополнительное поле">−</button>` : ''}${index === null && EXTRA_FIELDS.includes(key) && editable && !passwordOnly ? `<button type="button" class="add-field" data-action="add-field" data-field="${key}" aria-label="Добавить: ${label}" ${advanced ? '' : 'hidden'}>+</button>` : ''}</label><input id="${id}" ${index === null ? `name="${key}"` : `data-extra-field="${key}"`} type="${secret ? 'password' : 'text'}" value="${esc(value || '')}" autocomplete="off" maxlength="100000" ${editable ? '' : 'readonly'} ${key === 'title' ? 'required' : ''} >${secret ? `<div class="password-buttons"><button type="button" data-action="copy-secret" data-target="${id}">${icon('copy')}Копировать</button>${key === 'password' && index === null && editable ? '<button type="button" data-action="generate-entry">Сгенерировать</button>' : ''}</div>` : ''}</div>`;
    };
    const fields = (passwordOnly ? ['password', 'note'] : Object.keys(FIELD_LABELS)).map(key => {
      if (key === 'note') return `<div class="field" ${!editable && !values.note ? 'hidden' : ''}><label for="entry-note">Заметка</label><textarea id="entry-note" name="note" maxlength="100000" ${editable ? '' : 'readonly'}>${esc(values.note)}</textarea></div>`;
      if (!editable && !values[key] && !(extra[key] || []).some(Boolean)) return '';
      return `<div data-field-group="${key}">${field(key, values[key])}${(extra[key] || []).map((value, index) => field(key, value, index)).join('')}</div>`;
    }).join('');
    target.innerHTML = `<header class="editor-top"><button class="mobile-menu" data-action="back-list">${icon('back')}Все записи</button><span class="save-state">${entry?.deleted_at ? 'В корзине' : savedStatus()}</span><div class="editor-actions"><button class="icon-button quiet" data-action="export" aria-label="Скачать зашифрованную копию">${icon('download')}</button><button class="icon-button quiet" data-action="lock" data-allow-busy aria-label="Заблокировать">${icon('lock')}</button></div></header><form id="entry-form" class="editor-content" data-entry-type="${passwordOnly ? 'password' : 'account'}"><div class="editor-heading"><span class="record-badge">${passwordOnly ? '*' : entry ? esc(initials(entry.title)) : icon('plus')}</span><div><h1>${entry ? esc(entry.title) : passwordOnly ? 'Прочий пароль' : 'Новая запись'}</h1><p>${passwordOnly ? 'Пароль и заметка' : 'Учётные данные'}</p></div></div>${fields}${passwordOnly ? '' : `<div class="field"><label for="entry-category">Категория</label><select id="entry-category" name="category" ${editable ? '' : 'disabled'}><option value="">Без категории</option>${categoryRows(state.doc).map(({id, path}) => `<option value="${esc(id)}" ${values.category === id ? 'selected' : ''}>${esc(path)}</option>`).join('')}</select></div>`}<div class="entry-options"><label><input type="checkbox" id="entry-reveal">Показать пароль</label><button type="button" class="advanced-options" data-action="advanced-options" aria-pressed="${advanced}">Продвинутые настройки</button></div><label class="advanced-field" ${advanced && editable ? '' : 'hidden'}><input type="checkbox" name="allow_spaces" ${values.allow_spaces ? 'checked' : ''} ${editable ? '' : 'disabled'}> Разрешить пробелы в этой записи</label><p id="form-error" class="form-error"></p><div class="editor-bottom">${entry?.deleted_at ? '<button class="quiet" type="button" data-action="restore-entry">Восстановить</button><button class="danger secondary" type="button" data-action="purge-entry">Удалить навсегда</button>' : `<button class="quiet ${entry ? 'danger' : ''}" type="button" data-action="${entry ? 'trash-entry' : 'cancel-entry'}">${entry ? 'В корзину' : 'Отмена'}</button><button class="primary" type="${viewing ? 'button' : 'submit'}" ${viewing ? 'data-action="edit-entry"' : ''}>${viewing ? 'Редактировать' : 'Сохранить'}</button>`}</div></form>`;
    target.querySelector('#entry-form').dataset.entryColor = values.color || '';
    target.querySelector('#entry-form').dataset.category = values.category || '';
    target.querySelector('#entry-reveal').addEventListener('change', event => {
      target.querySelectorAll('[name="password"],[name="second_password"],[data-extra-field="password"],[data-extra-field="second_password"]').forEach(node => { node.type = event.target.checked ? 'text' : 'password'; });
    });
    if (passwordOnly) target.querySelector('#entry-password').required = true;
    if (state.editingNew) target.querySelector(passwordOnly ? '#entry-password' : '#entry-title').focus();
  }
  function editorValues() {
    const form = document.querySelector('#entry-form'); if (!form) return null;
    const data = new FormData(form), values = Object.fromEntries(FIELDS.map(f => [f, String(data.get(f) || '')])); values.category = data.get('category') || null;
    const additional = {};
    form.querySelectorAll('[data-extra-field]').forEach(node => { (additional[node.dataset.extraField] ||= []).push(node.value); });
    if (Object.keys(additional).length) values.additional_fields = additional;
    if (data.has('allow_spaces')) values.allow_spaces = true;
    if (form.dataset.entryColor) values.color = form.dataset.entryColor;
    if (form.dataset.entryType === 'password') { values.entry_type = 'password'; values.category = form.dataset.category || null; values.title = passwordTitle(values.note); }
    return values;
  }
  async function saveEntry() {
    if (state.selected && !state.editingEntry) return;
    const values = editorValues(); if (!values?.title.trim()) throw new Error('Укажите название записи.');
    const old = state.doc.entries[state.selected];
    if (spaceFields(values).some(key => old?.allow_spaces || (values[key] || '') !== (old?.[key] || '') ||
        JSON.stringify(values.additional_fields?.[key] || []) !== JSON.stringify(old?.additional_fields?.[key] || []))) throw new Error(SPACE_MESSAGE);
    if (values.entry_type === 'password' && !values.password) throw new Error('Укажите пароль.');
    const next = clone(state.doc), id = state.selected || crypto.randomUUID();
    next.entries[id] = { ...values, id, deleted_at: null, updated_at: now() }; next.drafts = {};
    await persist(next); state.selected = id; state.editingEntry = false; state.editingNew = false; state.dirty = false; workspace(); toast(state.record.drive ? 'Запись зашифрована · ожидает синхронизации' : 'Запись сохранена');
  }
  async function confirmLeave() {
    if (!state.dirty) return true;
    const choice = await ask('Сохранить изменения?', 'В записи есть несохранённые изменения.', [{ value: 'cancel', label: 'Остаться' }, { value: 'discard', label: 'Не сохранять' }, { value: 'save', label: 'Сохранить', primary: true }]);
    if (choice === 'cancel') return false;
    if (choice === 'save') await saveEntry(); else if (Object.keys(state.doc.drafts).length) { const next = clone(state.doc); next.drafts = {}; await persist(next, true); }
    state.dirty = false; return true;
  }
  function showModal(title, content) { modal.innerHTML = `<div class="modal-head"><h2>${title}</h2><button class="icon-button quiet" data-action="close-modal" aria-label="Закрыть">${icon('close')}</button></div>${content}`; modal.showModal(); }
  function closeModal() { modal.close(); modal.replaceChildren(); }
  function ask(title, message, buttons, details = '') {
    return new Promise(resolve => {
      showModal(title, `<p>${esc(message)}</p>${details}<div class="modal-actions">${buttons.map(b => `<button data-allow-busy data-choice="${b.value}" class="${b.primary ? 'primary' : 'secondary'}">${b.label}</button>`).join('')}</div>`);
      const finish = value => { modal.removeEventListener('click', onClick); modal.removeEventListener('cancel', onCancel); modal.removeEventListener('close', onClose); closeModal(); resolve(value); };
      const onClick = e => { const button = e.target.closest('[data-choice]'); if (button) finish(button.dataset.choice); else if (e.target.closest('[data-action="close-modal"]')) finish('cancel'); };
      const onCancel = e => { e.preventDefault(); finish('cancel'); };
      const onClose = () => { if (!modal.open) finish('cancel'); };
      modal.addEventListener('click', onClick); modal.addEventListener('cancel', onCancel); modal.addEventListener('close', onClose);
    });
  }
  async function copy(text, password = false) {
    try {
      if (androidVault) androidVault.copyText(text);
      else await navigator.clipboard.writeText(text);
    }
    catch { throw new Error('Браузер не разрешил копирование. Выделите текст и скопируйте вручную.'); }
    if (password) { copiedPassword = text; clearTimeout(clipTimer); clipTimer = setTimeout(clearClipboard, 300000); }
    toast(password ? 'Пароль скопирован. Через 5 минут попробуем очистить текущий буфер.' : 'Скопировано');
  }
  async function clearClipboard() {
    clearTimeout(clipTimer); const previous = copiedPassword; copiedPassword = null;
    if (!previous) return;
    try {
      if (androidVault) androidVault.clearClipboard(previous);
      else if (await navigator.clipboard.readText() === previous) await navigator.clipboard.writeText('');
    } catch { /* Browser permissions may prohibit reading. Never clear unknown content. */ }
  }
  async function lock() {
    selectedEntries.clear(); selectionAnchor = null; document.querySelector('#record-context-menu')?.remove();
    if (!state.token) return;
    // Requests stop on lock; the separate Google authorization remains in memory.
    // Drafts remain encrypted in session
    // memory if their destination is unavailable; the UI never claims disk persistence.
    const record = state.record, values = state.dirty ? editorValues() : null;
    state.view = 'locking';
    refreshStartupBadge();
    closeModal(); app.replaceChildren(); state.generation++;
    let failure = false;
    if (values) { const next = clone(state.doc); next.drafts[state.selected || 'new'] = values; try { await persist(next, true); } catch { failure = true; } }
    pauseDrive();
    if (state.record?.filePending) failure = true;
    const locked = state.record || record;
    stopWorker(); state.token = null; state.doc = null; state.selected = null; state.editingNew = false; state.dirty = false;
    clearClipboard(); unlockScreen(locked); if (failure) toast('Не удалось сохранить часть изменений на телефоне. После разблокировки экспортируйте .pmvault и проверьте свободное место.');
  }
  async function openRecord(record) { state.generation++; stopWorker(); state.token = null; state.doc = null; state.dirty = false; state.selected = null; state.editingNew = false; refreshStartupBadge(); unlockScreen(record); }
  async function importFile(file) {
    if (!file) return; if (file.size > 16 * 1024 * 1024) throw new Error('Максимальный размер хранилища — 16 МиБ.');
    const blob = new Uint8Array(await file.arrayBuffer()); inspect(blob);
    const record = { id: crypto.randomUUID(), name: file.name.replace(/\.pmvault$/i, ''), blob, backups: [], updatedAt: now(), fileHandle: null, imported: true };
    await openRecord(record);
  }
  async function doUnlock() {
    const secret = document.querySelector('#unlock-secret').value, recoveryMode = state.recoveryMode;
    let newPassword;
    if (recoveryMode) { newPassword = document.querySelector('#recovery-password').value; validatePassword(newPassword); if (newPassword !== document.querySelector('#recovery-repeat').value) throw new Error('Мастер-пароли не совпадают.'); }
    const generation = state.generation;
    const result = await rpc('open', { blob: state.record.blob, secret, recovery: recoveryMode, newPassword, backups: state.record.backups || [], wire: !!state.record.wire, version: state.record.wire });
    if (generation !== state.generation) return;
    if (recoveryMode) {
      const encoded = await rpc('encode', { token: result.token });
      const record = state.record.localFile ? await writeLocalVault(state.record, encoded.blob) : state.record;
      const recovered = { ...record, blob: encoded.blob, backups: result.backups, updatedAt: now(), filePending: !!state.record.fileHandle };
      state.record = await putVault(recovered);
    } else {
      const existing = await getVault(state.record.id);
      if (!existing) state.record = await putVault(state.record);
      else if ((existing.sequence || 0) !== (state.record.sequence || 0)) throw new Error('Хранилище обновлено в другой вкладке. Откройте его заново из списка.');
    }
    state.record = await flushFile(state.record);
    state.token = result.token; state.doc = result.document;
    if ([...Object.values(state.doc.entries), ...Object.values(state.doc.drafts)].some(record => record.old_passwords)) await persist(clone(state.doc), true);
    if (state.doc.settings.vault_name) state.record = await putVault({ ...state.record, name: state.doc.settings.vault_name }); phoneHome = true; state.category = 'all'; state.query = ''; state.selected = null; state.editingNew = false; state.dirty = false; lastActivity = Date.now();
    if (state.record.drive && state.doc.sync?.pending) state.record = await putVault({ ...state.record, cloudPending: true });
    if (state.record.wire) {
      const encoded = await rpc('encode', { token: state.token });
      state.record = await putVault({ ...state.record, blob: encoded.blob, wire: null });
    }
    await refreshRecent(); workspace();
    syncSchedule.reset(syncMinutes(state.doc.settings));
    remoteCheckPending = true; remoteCheckDeclined = false;
    rememberOpenedVault(inspect(state.record.blob).header.vault_id);
    if (Object.keys(state.doc.drafts).length) {
      const choice = await ask('Продолжить черновик?', 'Перед блокировкой были сохранены незавершённые изменения.', [{ value: 'cancel', label: 'Позже' }, { value: 'resume', label: 'Продолжить', primary: true }]);
      if (choice === 'resume' && state.doc) { const [id, draft] = Object.entries(state.doc.drafts)[0]; state.selected = state.doc.entries[id] ? id : null; state.editingNew = !state.selected; workspace(); state.editingEntry = true; renderEditor(draft); state.dirty = true; }
    }
    if (!state.dirty && state.doc.settings.entry_input?.check !== false && !state.lockRequested) await checkEntrySpaces(false);
  }
  function generator(intoEditor = false) {
    const options = generatorOptions;
    showModal('Генератор паролей', `<form id="generator-form" class="form"><div class="field-grid"><div class="field"><label for="gen-length">Длина</label><input id="gen-length" name="length" type="number" min="8" max="128" value="${options.length}" required></div><div class="field"><label for="gen-count">Количество</label><input id="gen-count" name="count" type="number" min="1" max="100" value="${options.count}" required></div></div><div class="checkboxes">${[['lower', 'a–z'], ['upper', 'A–Z'], ['digits', '0–9'], ['symbols', '!@#'], ['exclude_similar', 'Без похожих символов']].map(([key, label]) => `<label><input type="checkbox" name="${key}" ${options[key] ? 'checked' : ''}> ${label}</label>`).join('')}</div><div class="field"><label for="gen-output">Результат</label><textarea id="gen-output" class="generator-output" readonly placeholder="Нажмите «Сгенерировать»"></textarea></div><p id="form-error" class="form-error"></p><div class="modal-actions">${intoEditor ? '<button type="button" class="secondary" data-action="use-generated">Вставить первый</button>' : ''}<button class="primary" type="submit">Сгенерировать</button></div></form>`);
  }
  function categoryDialog(id = '', defaultParent = '') {
    const name = state.doc.categories[id] || '';
    showModal(id ? 'Категория' : 'Новая категория', `<form id="category-form" class="form" data-id="${esc(id)}"><div class="field"><label for="category-name">Название</label><input id="category-name" name="name" value="${esc(name)}" maxlength="256" required></div><div class="field"><label for="category-parent">Родительская категория</label><select id="category-parent"><option value="">Без родителя</option>${categoryRows(state.doc).filter(row => !id || !descendants(state.doc, id).has(row.id)).map(row => `<option value="${esc(row.id)}" ${(state.doc.category_parents?.[id] || defaultParent) === row.id ? 'selected' : ''}>${esc(row.path)}</option>`).join('')}</select></div><div class="field"><label for="category-color">Цвет</label><input id="category-color" type="color" value="${esc(state.doc.settings.category_colors?.[id] || state.doc.settings.accent_color || '#8864cb')}"></div><p id="form-error" class="form-error"></p><div class="modal-actions">${id ? `<button type="button" class="secondary" data-action="add-subcategory" data-id="${esc(id)}">Создать подкатегорию</button><button type="button" class="danger secondary" data-action="delete-category" data-id="${esc(id)}">Удалить категорию</button>` : ''}<button class="primary" type="submit">${id ? 'Сохранить' : 'Создать категорию'}</button></div></form>`);
    document.querySelector('#category-name').focus();
  }
  function syncSettingsFields() {
    const minutes = syncMinutes(state.doc.settings);
    return `<div class="field"><label class="sync-toggle" for="sync-auto"><span>Автоматическая синхронизация Google Drive</span><input id="sync-auto" type="checkbox" ${minutes ? 'checked' : ''}></label><label for="sync-minutes">Интервал в минутах</label><input id="sync-minutes" type="number" min="1" max="1440" step="1" value="${minutes || 5}" ${minutes ? '' : 'disabled'}><small>По умолчанию — 5 минут. Отключите автоматическую синхронизацию для режима «Только вручную». До отправки изменения Drive остаются в памяти вкладки.</small></div>`;
  }
  function settings() {
    const status = !connected() || !state.record.drive ? ['не подключен', 'disconnected'] : state.record.cloudPending || state.doc.sync?.pending ? ['Требует синхронизации', 'pending'] : ['Подключен', 'connected'];
    showModal('Настройки хранилища', `<form id="settings-form" class="form"><h3>Кастомизация</h3><div class="field"><label for="settings-accent">Основной цвет интерфейса</label><input id="settings-accent" name="accent_color" type="hidden" value="${esc(state.doc.settings.accent_color || '#8864cb')}"><button id="accent-color-button" type="button" class="secondary" data-action="choose-accent">${esc(state.doc.settings.accent_color || '#8864cb')}</button></div><div class="field"><label for="settings-theme">Тема</label><select id="settings-theme" name="theme">${[['system','Системная'],['light','Светлая'],['dark','Тёмная']].map(([key,label]) => `<option value="${key}" ${state.doc.settings.theme === key ? 'selected' : ''}>${label}</option>`).join('')}</select></div><hr class="settings-separator"><h3>Общие</h3><div class="field"><label for="lock-minutes">Автоблокировка, минут</label><input id="lock-minutes" type="number" name="lock_minutes" min="1" max="1440" value="${state.doc.settings.lock_minutes}"></div><hr class="settings-separator"><div class="field"><label for="settings-vault-name">Имя хранилища</label><input id="settings-vault-name" name="vault_name" maxlength="100" value="${esc(state.record.name)}" required></div><hr class="settings-separator"><button type="button" class="secondary settings-single" data-action="drive-settings">Google Drive — Действия</button><p id="drive-connection-status" class="drive-status ${status[1]}">Google Drive — ${status[0]}</p><button type="button" class="secondary settings-single" data-action="drive-sync" ${connected() ? '' : 'disabled'}>Синхронизировать сейчас</button>${syncSettingsFields()}<hr class="settings-separator"><button type="button" class="secondary settings-single" data-action="export">Скачать зашифрованный экспорт</button><button type="button" class="secondary settings-single" data-action="save-file">Экспортировать файл</button><button type="button" class="secondary settings-single" data-action="backups">Резервные состояния</button><hr class="settings-separator"><button type="button" class="danger secondary settings-single" data-action="deletion-settings">Удаление/Отключение</button><hr class="settings-separator"><label><input type="checkbox" name="check_updates" ${state.doc.settings.check_updates !== false ? 'checked' : ''}> Проверять обновления при запуске</label>${androidVault ? '<button type="button" class="secondary settings-single" data-action="check-updates">Проверить обновления</button>' : ''}${androidVault ? '<button type="button" class="secondary settings-single" data-action="show-releases">Версии приложения</button>' : ''}<label><input type="checkbox" name="check_entries" ${state.doc.settings.entry_input?.check !== false ? 'checked' : ''}> Правильность написания записей при запуске</label><button type="button" class="secondary settings-single" data-action="check-entries">Проверить правильность записей</button><p class="storage-summary">Изменения автоматически сохраняются в зашифрованном виде на телефоне. Экспортируйте файл или подключите Google Drive для резервной копии.</p><div class="modal-actions"><button class="primary" type="submit">Сохранить</button></div></form>`);
  }
  async function commitSyncStage(staged) {
    try {
      const record = state.record.localFile ? await writeLocalVault(state.record, staged.blob) : state.record;
      const saved = await saveSnapshot(record, staged.blob, true);
      await rpc('commit', { token: state.token, stage: staged.stage });
      state.record = saved; state.doc = staged.document;
    } catch (e) { await rpc('discard', { token: state.token }).catch(() => {}); throw e; }
  }
  function startSync() { startDriveJob(token => syncDrive(token)); }
  function startDriveJob(operation) {
    if (syncJob) return;
    const token = state.token;
    const job = operation(token)
      .catch(failure => {
        if (state.token === token && !state.lockRequested && failure.name !== 'AbortError') error(failure.message);
      }).finally(() => { if (syncJob === job) syncJob = null; });
    syncJob = job;
  }
  function requireSyncVault(token) {
    if (state.token !== token || state.lockRequested) throw new DOMException('Обмен остановлен', 'AbortError');
  }
  async function syncCommit(token, operation) {
    while (state.busy) await uiIdle;
    requireSyncVault(token);
    await withUiLock(operation);
  }
  async function syncDrive(token, prefetched = null, existingTransport = null) {
    remoteCheckDeclined = false; remoteCheckPending = false;
    if (!state.doc) throw new Error('Сначала откройте хранилище.');
    toast('Синхронизация..', true);
    syncSchedule.reset(syncMinutes(state.doc.settings));
    const transport = existingTransport || await driveTransport();
    requireSyncVault(token);
    const identity = driveIdentity || await transport.identity();
    requireSyncVault(token);
    if (state.record.drive?.id && state.record.drive.id !== identity.id) throw new Error('Выбран другой Google-аккаунт. Подключите прежний аккаунт.');
    const pendingLocal = !!state.record.cloudPending;
    const before = new TextDecoder().decode(canonical({ ...state.doc, revision: 0 }));
    const vaultId = inspect(state.record.blob).header.vault_id;
    let remote = prefetched || await transport.fetch();
    let finished = false, checkpointSaved = false, lastBlob;
    for (let pass = 0; pass < 4; pass++) {
      let pending;
      await syncCommit(token, async () => {
        if (state.dirty) throw new Error('Сохраните запись, чтобы продолжить синхронизацию.');
        state.record = await putVault({ ...state.record, drive: { ...identity, folder: transport.folder }, cloudPending: true });
        await commitSyncStage(await rpc('sync-prepare', { token, remote }));
        pending = state.doc.sync.pending;
        lastBlob = state.record.blob;
        if (!modal.open) {
          if (state.selected && !state.doc.entries[state.selected]) state.selected = null;
          if (state.query) { refreshSelectionList(); renderEditor(); }
          else workspace();
        }
      });
      if (!pending) { finished = true; break; }
      requireSyncVault(token);
      await transport.checkpoint(vaultId, lastBlob);
      checkpointSaved = true;
      const confirmed = await transport.publish(pending.id, unb64(pending.blob));
      await syncCommit(token, async () => commitSyncStage(await rpc('sync-ack', { token, id: pending.id, blob: confirmed })));
      remote = await transport.fetch();
    }
    if (!finished) throw new Error('Появляются новые облачные изменения. Повторите обмен; очередь сохранена.');
    requireSyncVault(token);
    const changed = before !== new TextDecoder().decode(canonical({ ...state.doc, revision: 0 }));
    if (!checkpointSaved && (pendingLocal || changed)) await transport.checkpoint(vaultId, lastBlob);
    await syncCommit(token, async () => {
      if (state.record.blob === lastBlob) state.record = await putVault({ ...state.record, cloudPending: false, filePending: false });
      const count = Object.keys(conflicts(state.doc.sync.state)).length;
      toast(count ? `Синхронизация выполнена! Конфликтов: ${count}. Выберите варианты в Google Drive → Конфликты.` : 'Синхронизация выполнена!');
      const label = document.querySelector('.save-state');
      if (label && !state.dirty && state.selected && !state.doc.entries[state.selected]?.deleted_at) label.textContent = savedStatus();
    });
  }
  function driveDialog() {
    showModal('Google Drive', `<p>Google получает только зашифрованные файлы. Мастер-пароль и ключ восстановления остаются здесь.</p>
      ${!connected() ? `<p>Войдите в Google и разрешите доступ к файлам приложения.</p><button id="google-connect" class="primary" data-action="drive-connect" disabled>Подготовка входа…</button>` : `<p>${esc(driveIdentity?.email || state.record?.drive?.email || 'Google подключён')}</p><div class="inline-actions">${state.doc ? '<button class="primary" data-action="drive-sync">Сохранить и синхронизировать</button><button class="secondary" data-action="drive-conflicts">Конфликты</button>' : ''}<button class="secondary" data-action="drive-list">Все копии Google Drive</button><button class="quiet" data-action="drive-disconnect">Отключить Google Drive</button></div>`}
      <p id="drive-connect-progress" class="notice" role="status" hidden><span class="loading-dot" aria-hidden="true"></span>Подключение..</p>
      <p id="form-error" class="form-error"></p><p class="notice">${persistentSessionEnabled() ? 'Подключение Google запоминается на срок до 30 дней и восстанавливается после перезагрузки. Отключение Google завершает сохранённую сессию.' : 'Длительный вход на этом сайте пока недоступен. Подключение сохраняется при блокировке хранилища; после перезагрузки или истечения доступа Google может запросить повторный вход.'} При ошибке сети скачайте .pmvault перед закрытием.</p>`);
    const control = document.querySelector('#google-connect');
    if (control) void loadGoogle().then(() => {
      if (modal.contains(control)) { control.textContent = 'Войти в Google'; control.disabled = false; }
    }).catch(e => {
      if (modal.contains(control)) { control.textContent = 'Повторить подготовку'; control.dataset.action = 'drive-settings'; control.disabled = false; error(e.message); }
    });
  }
  async function connectDrive(node) {
    oauthPending = true;
    toast('Подключение..', true);
    const progress = document.querySelector('#drive-connect-progress');
    if (progress) progress.hidden = false;
    try {
      const result = await authorize(GOOGLE_WEB_CLIENT_ID, { redirect: node?.dataset?.redirect === 'true', preservePage: !!state.record });
      if (result === null) return;
      driveCache.clear();
      driveIdentity = await (await driveTransport()).identity();
      toast('Google Drive подключён');
      if (state.doc) { closeModal(); startSync(); }
      else await listCloud();
    } finally {
      oauthPending = false;
      if (progress) progress.hidden = true;
      const notice = document.querySelector('#toast');
      if (notice.textContent === 'Подключение..') notice.hidden = true;
    }
  }
  async function listCloud(refresh = true) {
    if (refresh) { const transport = await driveTransport(); cloudCopies = await transport.checkpoints(); }
    const { latest, others } = groupCopies(cloudCopies, lastOpenedVault());
    const times = copyTimes(cloudCopies);
    const row = (copy, pinned = false) => `<div class="backup-row cloud-copy ${pinned ? 'last-opened-copy' : ''}" data-copy-id="${esc(copy.id)}"><div><strong>${esc(copy.vaultName || copy.name || 'Хранилище')}</strong><small>${esc(times.get(copy.id))}</small><small>${esc(copy.name)}</small></div>${state.doc ? `<button class="secondary small" data-action="drive-compare" data-index="${cloudCopies.indexOf(copy)}">Различия</button>` : ''}<button class="secondary small" data-action="drive-open" data-index="${cloudCopies.indexOf(copy)}">Открыть</button><button class="danger secondary small" data-action="drive-delete" data-index="${cloudCopies.indexOf(copy)}">Удалить хранилище</button></div>`;
    showModal('Копии в Google Drive', `<p>Новые копии показаны первыми. Время сохранения указано в UTC.</p>${latest ? `<section class="last-opened-section"><h3>Последнее открытое хранилище</h3>${row(latest, true)}</section>` : ''}${others.length ? `<h3>Все резервные копии</h3>${others.map(copy => row(copy)).join('')}` : ''}${!cloudCopies.length ? '<p>В Google Drive пока нет доступных копий хранилищ.</p>' : ''}<p id="form-error" class="form-error"></p>`);
  }
  function changeList(changes) {
    if (!changes.length) return '<p>Изменившихся записей нет.</p>';
    return '<ul class="entry-review">' + changes.map(({title, fields}) =>
      '<li><strong>' + esc(title) + '</strong><span>' + esc(fields.join(', ')) + '</span></li>').join('') + '</ul>';
  }
  async function checkEntrySpaces(manual) {
    if (!state.doc || (manual && !await confirmLeave())) return;
    const issues = spaceProblems(state.doc);
    if (!issues.length) { if (manual) toast('Записи проверены. Проблем с пробелами нет.'); return; }
    showModal('Проверка правильности записей',
      '<p>Пробелы найдены в перечисленных полях. Можно исправить каждую запись вручную или применить исправление ко всем записям.</p>' +
      '<ul class="entry-review">' + issues.map(({entry, fields}) => '<li><button type="button" class="secondary" data-action="edit-space-issue" data-id="' + esc(entry.id) + '">' +
        esc(entry.title) + '</button><span>' + esc(fields.map(field => FIELD_NAMES[field]).join(', ')) + '</span></li>').join('') +
      '</ul><div class="modal-actions"><button class="secondary" data-action="close-modal">Позже</button><button class="primary" data-action="repair-spaces">Исправить автоматически</button></div>');
  }
  function showConflicts() {
    const all = state.doc.sync ? conflicts(state.doc.sync.state) : {};
    showModal('Конфликты', Object.keys(all).length ? Object.entries(all).map(([key, variants]) => `<div class="notice"><strong>${esc(key.startsWith('category_color:') ? 'Цвет категории: ' + (state.doc.categories[key.split(':')[1]] || 'Удалённая категория') : key)}</strong>${Object.entries(variants).map(([dot, value], n) => {
      const hiddenId = 'conflict-' + dot.replaceAll(':', '-');
      const extra = value && typeof value === 'object' ? additionalFields(value) : {};
      const rows = [...(value?.second_password ? [['second_password', FIELD_LABELS.second_password, value.second_password]] : []), ...Object.entries(extra).flatMap(([field, items]) => items.map((text, index) => [field, `${FIELD_LABELS[field]} №${index + 2}`, text]))];
      const extraSecrets = rows.map(([field, label, text], index) => `<label>${label}</label><input id="${hiddenId}-extra-${index}" ${['password', 'second_password'].includes(field) ? 'data-conflict-secret type="password"' : 'type="text"'} value="${esc(text)}" readonly>`).join('');
      return `<div class="backup-row"><div><p>${esc(typeof value === 'string' ? value : value === null ? (key.startsWith('category_color:') ? 'Цвет по умолчанию' : 'Категория удалена') : value.purged_at ? 'Запись удалена навсегда' : `${value.title}${value.deleted_at ? ' · В корзине' : ''}`)}</p>${value?.password !== undefined ? `<p>${esc(value.site)}<br>${esc(value.username)} · ${esc(value.email)}<br>${esc(value.phone)}<br>${esc(value.note)}<br>${esc(value.updated_at)}</p><div class="password-input"><input id="${hiddenId}" type="password" value="${esc(value.password)}" readonly><button class="icon-button" data-action="reveal" data-target="${hiddenId}" aria-label="Показать пароль">${icon('eye')}</button></div>${extraSecrets}` : ''}</div><button class="secondary small" data-action="drive-resolve" data-key="${esc(key)}" data-dot="${esc(dot)}">Выбрать ${n + 1}</button></div>`;
    }).join('')}</div>`).join('') : '<p>Конфликтов нет.</p>');
  }
  function help() { showModal('Ваше личное пространство', '<p>Создайте хранилище, задайте мастер-пароль и сохраните запасной ключ. Все поля шифруются на вашем устройстве; сайт не получает содержимое записей.</p><p class="notice">Для обмена с Windows используйте .pmvault. Google Drive подключается через настройки хранилища. На этом этапе используйте вымышленные данные.</p><p>Выберите файл на ПК или Google Drive. Хранилище сохраняется в зашифрованном виде на телефоне. Без прямого доступа к файлу используйте скачивание .pmvault.</p><div class="modal-actions"><button class="primary" data-action="close-modal">Понятно</button></div>'); }

  async function deleteVault(id) {
    const record = await getVault(id); if (!record) return;
    const cloud = record.drive && connected();
    const choice = await ask('Удалить хранилище «' + record.name + '»?', 'Удаление уберёт хранилище и его историю с этого телефона. Экспортированные файлы сохранятся.' + (record.drive ? ' Облачные копии удаляются только отдельным действием.' : ''), [{ value: 'cancel', label: 'Отмена' }, { value: 'local', label: 'Удалить с телефона' }, ...(cloud ? [{ value: 'cloud', label: 'Удалить с телефона и из Drive' }] : [])]);
    if (!['local', 'cloud'].includes(choice)) return;
    if (choice === 'cloud') {
      const transport = await driveTransport();
      await transport.deleteVault(inspect(record.blob).header.vault_id);
    }
    if (state.record?.id === id) { pauseDrive(); stopWorker(); state.generation++; state.token = null; state.doc = null; state.record = null; state.dirty = false; state.selected = null; await clearClipboard(); }
    await forgetVault(id); await refreshRecent(); closeModal(); home(); toast('Хранилище удалено');
  }
  async function deleteCloudVault(copy) {
    if (!copy) return;
    if (await ask('Удалить хранилище из Google Drive?', 'Будут удалены все служебные версии выбранного хранилища, включая резервные копии. Файлы на ПК и другие хранилища сохранятся. Подключённые устройства могут загрузить свою копию снова.', [{ value: 'cancel', label: 'Отмена' }, { value: 'delete', label: 'Удалить', primary: true }]) !== 'delete') return;
    const transport = await driveTransport(), blob = await transport.readCheckpoint(copy.id), id = inspect(blob).header.vault_id;
    await transport.deleteVault(id);
    // Detach every open copy of this vault to prevent its background re-upload.
    for (const record of await listVaults()) if (inspect(record.blob).header.vault_id === id) {
      const saved = await putVault({ ...record, drive: null, cloudPending: false, filePending: true, memoryOnly: true });
      if (state.record?.id === saved.id) state.record = saved;
    }
    await refreshRecent(); await listCloud(); toast('Облачное хранилище удалено');
  }

  const actions = {
    'check-entries': () => checkEntrySpaces(true),
    'repair-spaces': async () => {
      const approval = await ask('Исправить пробелы?', 'Пробелы будут удалены из перечисленных реквизитов.', [{value:'cancel',label:'Отмена'},{value:'repair',label:'Исправить',primary:true}]);
      if (approval !== 'repair') { await checkEntrySpaces(false); return; }
      const next = clone(state.doc);
      repairSpaces(next);
      await persist(next);
      workspace();
      toast(spaceProblems(state.doc).length ? 'Некоторые записи требуют ручной правки.' : 'Пробелы исправлены');
    },
    'edit-space-issue': node => {
      const entry = state.doc.entries[node.dataset.id];
      if (!entry) return;
      closeModal();
      phoneHome = false;
      state.selected = entry.id;
      state.editingNew = false;
      state.editingEntry = !entry.deleted_at;
      state.dirty = false;
      workspace();
    },
    'deletion-settings': () => {
      closeModal();
      showModal('Удаление/Отключение', `<section class="danger-zone"><button type="button" class="danger secondary settings-single" data-action="delete-cloud-versions">Удалить облачные версии</button><button type="button" class="danger secondary settings-single" data-action="delete-vault" data-id="${esc(state.record.id)}">Удалить локальное сохранение</button>${androidVault ? '<button type="button" class="danger secondary settings-single" data-action="uninstall-app">Удалить приложение</button>' : ''}</section><div class="modal-actions"><button type="button" class="secondary" data-action="deletion-back">Назад</button></div>`);
    },
    'deletion-back': () => { closeModal(); settings(); },
    'check-updates': () => checkUpdates(true),
    'show-releases': () => AndroidVault.openReleases(),
    'delete-cloud-versions': async () => {
      if (!connected()) throw new Error('Сначала подключите Google Drive.');
      if (await ask('Удалить облачные версии?', 'Все служебные версии этого хранилища будут удалены из Drive. Локальная копия сохранится. Другие устройства могут загрузить свои версии повторно.', [{value:'cancel',label:'Отмена'},{value:'delete',label:'Удалить',primary:true}]) !== 'delete') return;
      const transport = await driveTransport(); await transport.deleteVault(inspect(state.record.blob).header.vault_id);
      state.record = await putVault({...state.record, drive:null, cloudPending:false});
      closeModal(); toast('Облачные версии удалены');
    },
    'uninstall-app': async () => { if (await ask('Удалить приложение?', 'Android предложит удалить приложение вместе с локальным сохранением. Сначала экспортируйте хранилище или выполните синхронизацию.', [{value:'cancel',label:'Отмена'},{value:'delete',label:'Удалить приложение',primary:true}]) === 'delete') AndroidVault.uninstall(); },

    'drive-start': async () => { if (connected()) await listCloud(); else { driveDialog(); } },
    'phone-home': async () => { if (!await confirmLeave()) return; phoneHome = true; state.query = ''; state.selected = null; state.editingNew = false; workspace(); },
    'mobile-nav': () => setMobileNav(true),
    'mobile-nav-close': () => setMobileNav(false),
    'drive-settings': async () => { closeModal(); driveDialog(); },
    'delete-vault': async node => deleteVault(node.dataset.id),
    'drive-delete': async node => deleteCloudVault(cloudCopies[Number(node.dataset.index)]),
    'drive-connect': connectDrive,
    'drive-list': listCloud,
    'drive-sync': async () => { if (!await confirmLeave()) return; closeModal(); startSync(); },
    'drive-conflicts': async () => showConflicts(),
    'drive-resolve': async node => { await commitSyncStage(await rpc('sync-resolve', { token: state.token, key: node.dataset.key, dot: node.dataset.dot })); state.record = await putVault({ ...state.record, cloudPending: true }); showConflicts(); toast('Вариант выбран · ожидает синхронизации'); },
    'drive-disconnect': async () => {
      await stopDrive();
      if (state.record?.drive) {
        download(state.record.blob, filename(state.record.name) + '-vault-export.pmvault');
        state.record = await putVault({ ...state.record, drive: null, fileHandle: null, filePending: true, cloudPending: false });
      }
      driveDialog();
    },
    'drive-compare': async node => {
      const copy = cloudCopies[Number(node.dataset.index)];
      if (!copy || !state.token) return;
      const transport = await driveTransport();
      const blob = await transport.readCheckpoint(copy.id);
      if (inspect(blob).header.vault_id !== inspect(state.record.blob).header.vault_id) throw new Error('Для сравнения откройте соответствующее хранилище.');
      const changes = await rpc('compare-copy', { token: state.token, blob, version: copy.version });
      showModal('Различия с копией Google Drive', changeList(changes) + '<div class="modal-actions"><button class="secondary" data-action="cloud-compare-back">Назад</button></div>');
    },
    'cloud-compare-back': () => listCloud(false),
    'drive-open': async node => {
      if (!await confirmLeave()) return;
      const copy = cloudCopies[Number(node.dataset.index)]; if (!copy) return;
      const transport = await driveTransport(), blob = await transport.readCheckpoint(copy.id); inspect(blob);
      closeModal(); await openRecord({ id: crypto.randomUUID(), name: copy.vaultName || 'Хранилище Google Drive', blob, wire: copy.version, backups: [], updatedAt: now(), drive: { ...driveIdentity, folder: transport.folder }, filePending: false });
    },
    'legacy-export': async node => { const old = oldVaults[Number(node.dataset.index)]; if (old) download(old.blob, filename(old.name) + '.pmvault'); },
    'legacy-delete': async node => {
      const old = oldVaults[Number(node.dataset.index)]; if (!old) return;
      if (await ask('Удалить прежнюю браузерную копию?', 'Продолжайте только после сохранения и проверки файла .pmvault. Это удалит также прежнюю историю этой копии.', [{ value: 'cancel', label: 'Отмена' }, { value: 'delete', label: 'Файл сохранён — удалить', primary: true }]) !== 'delete') return;
      await removeLegacy(old.id); await refreshRecent(); home();
    },
    home: async () => { if (state.token) { if (!await confirmLeave()) return; await lock(); } state.record = null; state.create = null; stopWorker(); await refreshRecent(); home(); },
    new: async () => { state.create = null; state.record = null; stopWorker(); newVault(); },
    'wizard-back': async () => { if (state.create.step === 1) { state.create = null; home(); } else if (state.create.step === 2) newVault(); else { stopWorker(); state.create.token = null; state.create.recovery = null; protection(); } },
    'choose-folder': async () => { if (!(typeof window.showDirectoryPicker === 'function')) { toast('Выбор папки недоступен. После создания вы сможете скачать файл.'); return; } state.create.directory = await window.showDirectoryPicker({ mode: 'readwrite', id: 'password-manager-vaults' }); document.querySelector('#vault-path').value = state.create.directory.name; },
    'finish-create': finishCreate,
    'save-file': async () => {
      if (!state.record || !await confirmLeave()) return;
      if (typeof window.showSaveFilePicker !== 'function') { download(state.record.blob, filename(state.record.name) + '-vault-export.pmvault'); closeModal(); return; }
      const handle = await window.showSaveFilePicker({ suggestedName: filename(state.record.name) + '.pmvault', types: [{ description: 'Хранилище', accept: { 'application/octet-stream': ['.pmvault'] } }] });
      // Selecting a nonempty destination requires its native overwrite confirmation.
      const previous = new Uint8Array(await (await handle.getFile()).arrayBuffer());
      const fileHash = previous.length ? await hash(previous) : null;
      const saved = await putVault({ ...state.record, fileHandle: handle, fileHash, filePending: true, memoryOnly: false });
      state.record = await flushFile(saved); closeModal(); await refreshRecent(); workspace();
    },
    'copy-recovery': () => copy(state.create.recovery),
    'save-recovery': async () => { download(state.create.recovery + '\n', filename(state.create.name) + '-recovery-key.txt', 'text/plain;charset=utf-8'); toast('Сохраните ключ отдельно от хранилища'); },
    import: async () => {
      if (localMode) return pickLocalVault();
      if (typeof window.showOpenFilePicker !== 'function') { document.querySelector('#file-input').click(); return; }
      const [handle] = await window.showOpenFilePicker({ types: [{ description: 'Хранилище', accept: { 'application/octet-stream': ['.pmvault'] } }], multiple: false });
      const file = await handle.getFile();
      if (file.size > 16 * 1024 * 1024) throw new Error('Максимальный размер — 16 МиБ.');
      const blob = new Uint8Array(await file.arrayBuffer()); inspect(blob);
      if (await handle.requestPermission({ mode: 'readwrite' }) !== 'granted') throw new Error('Для сохранения в этот файл нужен доступ на запись.');
      await openRecord({ id: crypto.randomUUID(), name: file.name.replace(/\.pmvault$/i, ''), blob, backups: [], updatedAt: now(), fileHandle: handle, fileHash: await hash(blob), filePending: false });
    },
    'open-recent': async node => { if (localMode) return pickLocalVault(); const record = await getVault(node.dataset.id); if (!record) throw new Error('Хранилище не найдено на этом устройстве.'); await openRecord(record); },
    'unlock-recovery': async () => unlockScreen(state.record, 'recovery'), 'unlock-normal': async () => unlockScreen(state.record),
    'choose-accent': async () => {
      const picker = document.createElement('dialog'); picker.id = 'accent-color-picker';
      picker.innerHTML = `<h3>Основной цвет интерфейса</h3><div class="field"><input id="accent-picker-value" type="color" value="${document.querySelector('#settings-accent').value}"></div><div class="modal-actions"><button type="button" class="secondary" data-action="reset-accent">по умолчанию</button><button type="button" class="secondary" data-action="cancel-accent">Отмена</button><button type="button" class="primary" data-action="accept-accent">Выбрать</button></div>`;
      modal.append(picker); picker.addEventListener('close', () => picker.remove(), {once:true}); picker.showModal();
    },
    'bulk-color': async () => { if (await prepareBulk()) bulkDialog('color'); },
    'bulk-category': async () => { if (await prepareBulk()) bulkDialog('category'); },
    'bulk-reset-color': async () => { if (await prepareBulk()) await saveBulk('color', null); },
    'bulk-delete': async () => deleteSelectedRecords(),
    'reset-accent': async () => { document.querySelector('#accent-picker-value').value = '#8864cb'; },
    'cancel-accent': async () => { document.querySelector('#accent-color-picker').close(); },
    'accept-accent': async () => {
      const value = document.querySelector('#accent-picker-value').value;
      document.querySelector('#settings-accent').value = value;
      document.querySelector('#accent-color-button').textContent = value;
      document.querySelector('#accent-color-picker').close();
    },
    'advanced-options': async node => {
      const enabled = node.getAttribute('aria-pressed') !== 'true'; node.setAttribute('aria-pressed', String(enabled));
      document.querySelectorAll('#entry-form .advanced-field, #entry-form .add-field').forEach(field => { field.hidden = !enabled; });
    },
    'remove-field': async node => {
      const group = node.closest('[data-field-group]'), key = group.dataset.fieldGroup;
      const removed = node.closest('.field');
      removed.querySelector('input').value = ''; removed.remove();
      group.querySelectorAll('[data-extra-field]').forEach((input, index) => {
        const id = `entry-${key}-${index}`, container = input.closest('.field'), label = container.querySelector('label');
        input.id = id; label.htmlFor = id; label.firstChild.textContent = `${FIELD_LABELS[key]} №${index + 2}`;
        const copy = container.querySelector('[data-action="copy-secret"]'); if (copy) copy.dataset.target = id;
      });
      state.dirty = true;
    },
    'add-field': async node => {
      const key = node.dataset.field, group = node.closest('[data-field-group]');
      const index = group.querySelectorAll('[data-extra-field]').length;
      if (index >= 100) throw new Error('Можно добавить до 100 дополнительных полей каждого типа.');
      const secret = ['password','second_password'].includes(key), id = `entry-${key}-${index}`;
      const container = document.createElement('div'); container.className = 'field advanced-field';
      container.innerHTML = `<label for="${id}">${FIELD_LABELS[key]} №${index + 2}<button type="button" class="remove-field" data-action="remove-field" aria-label="Удалить дополнительное поле">−</button></label><input id="${id}" data-extra-field="${key}" type="${secret && !document.querySelector('#entry-reveal').checked ? 'password' : 'text'}" autocomplete="off" maxlength="100000" >${secret ? `<div class="password-buttons"><button type="button" data-action="copy-secret" data-target="${id}">Копировать</button></div>` : ''}`;
      group.append(container); state.dirty = true; container.querySelector('input').focus();
    },
    'paste-passwords': async () => {
      if (!await confirmLeave()) return;
      const generation = state.generation;
      let text; try { text = androidVault ? androidVault.readClipboard() : await navigator.clipboard.readText(); } catch { throw new Error('Разрешите доступ к буферу обмена в браузере.'); }
      if (generation !== state.generation || !state.doc) return;
      const values = splitPasswords(text), next = clone(state.doc);
      if (values.some(hasSpace)) throw new Error(SPACE_MESSAGE);
      let number = nextPasswordNumber(next);
      for (const password of values) { const id = crypto.randomUUID(), note = String(number++); next.entries[id] = {...Object.fromEntries(FIELDS.map(key => [key, ''])), entry_type:'password', title:passwordTitle(note), note, password, category:null, id, deleted_at:null, updated_at:now()}; }
      await persist(next); state.selected = null; state.editingNew = false; state.dirty = false; workspace(); toast(`Добавлено паролей: ${values.length}`);
    },
    reveal: async node => { const input = document.getElementById(node.dataset.target); input.type = input.type === 'password' ? 'text' : 'password'; if (node.dataset.target.startsWith('conflict-')) node.closest('.backup-row').querySelectorAll('[data-conflict-secret]').forEach(field => { field.type = input.type; }); node.setAttribute('aria-label', input.type === 'password' ? 'Показать пароль' : 'Скрыть пароль'); },
    theme: async () => { const dark = document.documentElement.dataset.theme !== 'dark'; document.documentElement.dataset.theme = dark ? 'dark' : 'light'; if (state.doc) { const next = clone(state.doc); next.settings.theme = dark ? 'dark' : 'light'; await persist(next, true); } },
    help: async () => help(), 'close-modal': async () => closeModal(),
    lock,
    'switch-vault': async () => { if (!await confirmLeave()) return; await lock(); state.record = null; home(); },
    'edit-entry': async () => { state.editingEntry = true; renderEditor(); },
    'toggle-category': async node => {
      const id = node.dataset.id;
      const hidingSelected = !collapsedCategories.has(id) && state.category !== id && descendants(state.doc, id).has(state.category);
      if (hidingSelected && !await confirmLeave()) return;
      if (collapsedCategories.has(id)) collapsedCategories.delete(id); else collapsedCategories.add(id);
      if (hidingSelected) { state.category = id; state.selected = null; state.editingNew = false; }
      const draft = state.dirty ? editorValues() : null;
      workspace();
      if (draft) { renderEditor(draft); state.dirty = true; }
    },
    'add-subcategory': async node => categoryDialog('', node.dataset.id),
    'manage-category': async node => { if (await confirmLeave()) categoryDialog(node.dataset.id); },
    'delete-category': async node => {
      const id = node.dataset.id;
      if (!Object.hasOwn(state.doc.categories, id)) return;
      if (await ask('Удалить категорию?', 'Записи останутся без категории. Подкатегории сохранятся на уровень выше.', [{value:'cancel', label:'Отмена'}, {value:'delete', label:'Удалить', primary:true}]) !== 'delete') return;
      const next = clone(state.doc); removeCategory(next, id);
      for (const entry of Object.values(next.entries)) if (entry.category === id) { entry.category = null; entry.updated_at = now(); }
      for (const draft of Object.values(next.drafts)) if (draft.category === id) draft.category = null;
      await persist(next); state.category = 'all'; state.selected = null; state.editingNew = false; workspace(); toast('Категория удалена');
    },
    'new-entry': async () => { if (!await confirmLeave()) return; selectedEntries.clear(); selectionAnchor = null; state.selected = null; state.editingNew = true; state.dirty = false; workspace(); },
    'cancel-entry': async () => { if (!await confirmLeave()) return; state.selected = null; state.editingNew = false; workspace(); },
    'select-entry': async node => { if (!await confirmLeave()) return; state.selected = node.dataset.id; state.editingEntry = false; state.editingNew = false; state.dirty = false; workspace(); },
    filter: async node => { if (!await confirmLeave()) return; phoneHome = false; selectedEntries.clear(); selectionAnchor = null; state.category = node.dataset.id; state.selected = null; state.editingNew = false; workspace(); },
    'back-list': async () => { if (!await confirmLeave()) return; state.selected = null; state.editingNew = false; workspace(); },
    export: async () => { if (state.dirty) toast('Экспорт содержит последнее сохранённое состояние.'); download(state.record.blob, filename(state.record.name) + '-vault-export.pmvault'); },
    'copy-password': () => copy(document.querySelector('#entry-password').value, true),
    'copy-secret': node => copy(document.getElementById(node.dataset.target).value, true),
    'generate-entry': async () => generator(true), generator: async () => generator(false),
    'use-generated': async () => { const first = document.querySelector('#gen-output').value.split('\n')[0]; if (!first) return; closeModal(); document.querySelector('#entry-password').value = first; state.dirty = true; },
    'add-category': async () => { if (await confirmLeave()) categoryDialog(); },
    'trash-entry': async () => { const next = clone(state.doc); next.entries[state.selected].deleted_at = now(); next.entries[state.selected].updated_at = now(); delete next.drafts[state.selected]; await persist(next); state.selected = null; state.dirty = false; workspace(); },
    'restore-entry': async () => { const next = clone(state.doc); next.entries[state.selected].deleted_at = null; next.entries[state.selected].updated_at = now(); await persist(next); state.selected = null; state.dirty = false; workspace(); },
    'purge-entry': async () => { const choice = await ask('Удалить запись навсегда?', 'Запись исчезнет из актуального состояния. Прежние копии могут её содержать.', [{ value: 'cancel', label: 'Отмена' }, { value: 'delete', label: 'Удалить', primary: true }]); if (choice !== 'delete' || !state.doc) return; const next = clone(state.doc); delete next.entries[state.selected]; delete next.drafts[state.selected]; next.tombstones[state.selected] = now(); await persist(next); state.selected = null; state.dirty = false; workspace(); },
    'empty-trash': async () => {
      if (!await confirmLeave()) return;
      const ids = Object.values(state.doc.entries).filter(entry => entry.deleted_at).map(entry => entry.id);
      if (!ids.length) return;
      const choice = await ask('Очистить всю корзину?', `Удалить навсегда все записи из корзины (${ids.length})? Поиск не ограничивает очистку. Прежние резервные копии и экспорты могут содержать эти записи.`, [{ value: 'cancel', label: 'Отмена' }, { value: 'delete', label: 'Очистить корзину', primary: true }]);
      if (choice !== 'delete' || !state.doc) return;
      const next = clone(state.doc), time = now();
      for (const id of ids) { delete next.entries[id]; delete next.drafts[id]; next.tombstones[id] = time; }
      await persist(next); state.selected = null; state.editingNew = false; state.dirty = false; workspace(); toast('Корзина очищена');
    },
    settings: async () => settings(),
    backups: async () => { closeModal(); const all = [state.record.blob, ...(state.record.backups || [])]; showModal('Резервные состояния', `<p>Скачайте зашифрованное состояние и откройте его как отдельную копию. Актуальное хранилище останется на месте.</p>${all.map((_, index) => `<div class="backup-row"><div><strong>${index ? 'Предыдущее состояние ' + index : 'Актуальное состояние'}</strong><small>${index ? 'Файл сохранит прежние значения записей' : 'Последняя успешная запись'}</small></div>${index ? `<button class="secondary small" data-action="compare-backup" data-index="${index}">Различия</button>` : ''}<button class="secondary small" data-action="download-backup" data-index="${index}">Скачать</button></div>`).join('')}`); },
    'compare-backup': async node => {
      const blob = state.record.backups?.[Number(node.dataset.index) - 1];
      if (!blob) return;
      const changes = await rpc('compare-copy', { token: state.token, blob });
      showModal('Различия с резервным состоянием', changeList(changes) + '<div class="modal-actions"><button class="secondary" data-action="backups">Назад</button></div>');
    },
    'download-backup': async node => { const blob = [state.record.blob, ...(state.record.backups || [])][Number(node.dataset.index)]; if (blob) download(blob, filename(state.record.name) + '-state-' + node.dataset.index + '.pmvault'); }
  };
  function categoryDropTarget(event) {
    const row = event.target.closest('[data-category-id]');
    if (row) return row.dataset.categoryId;
    return event.target.closest('[data-action=filter][data-id=all]') ? null : undefined;
  }
  function validCategoryDrop(parent) {
    return state.doc && draggedCategory && parent !== undefined && !descendants(state.doc, draggedCategory).has(parent);
  }
  document.addEventListener('dragstart', event => {
    const row = event.target.closest('[data-category-id]');
    if (!row || !state.doc || state.busy) { event.preventDefault(); return; }
    draggedCategory = row.dataset.categoryId;
    event.dataTransfer.setData('application/x-password-manager-category', draggedCategory);
    event.dataTransfer.effectAllowed = 'move';
  });
  document.addEventListener('dragover', event => {
    if (!validCategoryDrop(categoryDropTarget(event))) return;
    event.preventDefault(); event.dataTransfer.dropEffect = 'move';
  });
  document.addEventListener('drop', event => {
    const parent = categoryDropTarget(event), source = draggedCategory, generation = state.generation;
    if (!validCategoryDrop(parent)) return;
    event.preventDefault(); draggedCategory = null;
    void safe(async () => {
      if (!await confirmLeave() || generation !== state.generation || !state.doc) return;
      const next = clone(state.doc); moveCategory(next, source, parent);
      await persist(next); collapsedCategories.delete(parent); state.category = source;
      state.selected = null; state.editingNew = false; workspace();
    });
  });
  document.addEventListener('dragend', () => { draggedCategory = null; });

  function clearSuggestionPopup() {
    suggestionPopup?.remove();
    suggestionPopup = null;
  }
  const entryField = input => input.dataset.extraField || input.name;
  function spacesAllowed() { return !!document.querySelector('#entry-form [name="allow_spaces"]')?.checked; }
  async function suggestionMenu(input, field, {value, entry}) {
    clearSuggestionPopup();
    const selection = await ask('Подсказка', 'Источник: ' + entry.title, [
      {value:'cancel',label:'Закрыть'}, {value:'hide',label:'Удалить подсказку'}
    ]);
    if (selection === 'hide') {
      const next = clone(state.doc);
      hideSuggestion(next, field, value);
      await persist(next, true);
    }
    if (input.isConnected && !state.lockRequested) {
      input.focus();
      showSuggestions(input);
    }
  }
  function showSuggestions(input) {
    clearSuggestionPopup();
    const field = entryField(input), query = input.value.toLowerCase();
    if (!state.doc || input.readOnly || !SUGGESTION_FIELDS.includes(field)) return;
    const items = suggestionSources(state.doc, field).filter(item => item.value.toLowerCase().includes(query) && item.value !== input.value).slice(0, 10);
    if (!items.length) return;
    const list = document.createElement('div');
    list.className = 'suggestion-popup';
    list.setAttribute('aria-label', 'Подсказки');
    for (const item of items) {
      const control = document.createElement('button');
      control.type = 'button';
      control.className = 'secondary';
      control.textContent = item.value;
      let timer, start, held = false;
      const clear = () => { clearTimeout(timer); start = null; };
      const menu = () => {
        clear();
        if (held) return;
        held = true;
        void safe(() => suggestionMenu(input, field, item));
      };
      control.addEventListener('pointerdown', event => {
        held = false;
        if (event.pointerType !== 'mouse') {
          start = [event.clientX, event.clientY];
          timer = setTimeout(menu, 530);
        }
      });
      control.addEventListener('pointermove', event => {
        if (start && Math.hypot(event.clientX - start[0], event.clientY - start[1]) > 10) clear();
      });
      for (const type of ['pointerup', 'pointercancel', 'pointerleave']) control.addEventListener(type, clear);
      control.addEventListener('contextmenu', event => { event.preventDefault(); menu(); });
      control.addEventListener('keydown', event => {
        if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) { event.preventDefault(); menu(); }
      });
      control.addEventListener('click', () => {
        if (held) return;
        if (!spacesAllowed() && hasSpace(item.value)) { toast(SPACE_MESSAGE); return; }
        input.focus();
        input.value = item.value;
        input.dispatchEvent(new Event('input', {bubbles:true}));
        clearSuggestionPopup();
      });
      list.append(control);
    }
    input.after(list);
    suggestionPopup = list;
  }
  function acceptsCredentialInput(input) {
    return input.matches?.('#entry-form input') && CREDENTIAL_FIELDS.includes(entryField(input));
  }
  document.addEventListener('beforeinput', event => {
    if (acceptsCredentialInput(event.target) && !spacesAllowed() &&
        hasSpace(event.data || event.dataTransfer?.getData('text/plain') || '')) {
      event.preventDefault();
      toast(SPACE_MESSAGE);
    }
  });
  document.addEventListener('paste', event => {
    if (acceptsCredentialInput(event.target) && !spacesAllowed() && hasSpace(event.clipboardData?.getData('text/plain') || '')) {
      event.preventDefault();
      toast(SPACE_MESSAGE);
    }
  });
  document.addEventListener('focusin', event => {
    if (acceptsCredentialInput(event.target)) showSuggestions(event.target);
    else if (!event.target.closest('.suggestion-popup')) clearSuggestionPopup();
  });
  document.addEventListener('pointerdown', event => {
    if (!event.target.closest('.suggestion-popup') && !acceptsCredentialInput(event.target)) clearSuggestionPopup();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && suggestionPopup) clearSuggestionPopup();
  });

  document.addEventListener('click', e => {
    document.querySelector('#record-context-menu')?.remove();
    const node = e.target.closest('[data-action]'); if (!node || node.disabled) return;
    if (syncJob && ['drive-start', 'drive-connect', 'drive-open', 'drive-compare', 'drive-list', 'drive-delete', 'drive-sync', 'drive-disconnect', 'drive-resolve', 'delete-cloud-versions', 'delete-vault', 'uninstall-app'].includes(node.dataset.action)) {
      e.preventDefault();
      toast('Дождитесь завершения обмена с Google Drive.');
      return;
    }
    if (node.dataset.action === 'lock' && state.busy) { pauseDrive(); state.lockRequested = true; if (modal.open) closeModal(); return; }
    if (node.dataset.action === 'close-modal' && modal.querySelector('[data-choice]')) return;
    if (node.dataset.action === 'select-entry') { e.preventDefault(); safe(() => selectRecords(node, e.ctrlKey || e.metaKey, e.shiftKey)); return; }
    if (node.closest('.workspace .sidebar') && !['mobile-nav', 'mobile-nav-close'].includes(node.dataset.action)) setMobileNav(false);
    const action = actions[node.dataset.action]; if (action) { e.preventDefault(); safe(() => action(node)); }
  });
  document.addEventListener('change', e => {
    if (e.target.id === 'entry-sort') { state.entrySort = e.target.value; rememberEntryOrder(state.entrySort, state.doc); document.querySelector('#records').innerHTML = recordList(); applyEntryColors(); }
    if (e.target.id === 'sync-auto') document.querySelector('#sync-minutes').disabled = !e.target.checked;
    if (e.target.name === 'location') { state.create.location = e.target.value; document.querySelector('#folder-options').hidden = e.target.value !== 'folder'; }
    if (e.target.id === 'recovery-confirm') document.querySelector('#finish-create').disabled = !e.target.checked;
  });
  document.addEventListener('input', e => {
    if (acceptsCredentialInput(e.target)) showSuggestions(e.target);
    if (e.target.closest('#entry-form')) { state.dirty = true; const label = document.querySelector('.save-state'); if (label) label.textContent = 'Есть несохранённые изменения'; }
    if (e.target.id === 'search') { state.query = e.target.value; document.querySelector('.workspace')?.classList.toggle('phone-searching', !!state.query); document.querySelector('#records').innerHTML = recordList(); applyEntryColors(); document.querySelector('#list-foot').textContent = visibleEntries().length + ' записей · Зашифровано на устройстве'; }
  });
  document.addEventListener('submit', e => {
    e.preventDefault(); const form = e.target;
    safe(async () => {
      if (form.id === 'create-location') { state.create.name = vaultName(document.querySelector('#vault-name').value); protection(); }
      else if (form.id === 'create-password') { const password = document.querySelector('#master-password').value; validatePassword(password); if (password !== document.querySelector('#master-repeat').value) throw new Error('Мастер-пароли не совпадают.'); const prepared = await rpc('prepare', { password, name: state.create.name }); state.create.token = prepared.token; state.create.recovery = prepared.recovery; recovery(); }
      else if (form.id === 'unlock-form') await doUnlock();
      else if (form.id === 'entry-form') await saveEntry();
      else if (form.id === 'category-form') {
        const name = document.querySelector('#category-name').value.trim(), id = form.dataset.id || crypto.randomUUID();
        if (!name) throw new Error('Введите название категории.');
        if (Object.entries(state.doc.categories).some(([key, value]) => key !== id && value === name)) throw new Error('Такая категория уже существует.');
        const next = clone(state.doc); next.categories[id] = name; next.category_parents ??= {};
        const parent = document.querySelector('#category-parent').value;
        if (parent) next.category_parents[id] = parent; else delete next.category_parents[id];
        validateParents(next);
        next.settings.category_colors ??= {}; next.settings.category_colors[id] = document.querySelector('#category-color').value;
        await persist(next); closeModal(); workspace();
      }
      else if (form.id === 'generator-form') { const data = new FormData(form), options = { length: Number(data.get('length')), count: Number(data.get('count')), ...Object.fromEntries(['lower', 'upper', 'digits', 'symbols', 'exclude_similar'].map(k => [k, data.has(k)])) }; const passwords = generate(options); generatorOptions = options; document.querySelector('#gen-output').value = passwords.join('\n'); }
      else if (form.id === 'bulk-form') { const field = form.dataset.field; await saveBulk(field, field === 'category' ? document.querySelector('#bulk-value').value || null : document.querySelector('#bulk-value').value); closeModal(); }
      else if (form.id === 'settings-form') {
        const next = clone(state.doc), previousInterval = syncMinutes(next.settings);
        next.settings.lock_minutes = Number(new FormData(form).get('lock_minutes'));
        next.settings.vault_name = vaultName(new FormData(form).get('vault_name'));
        next.settings.accent_color = new FormData(form).get('accent_color');
        next.settings.theme = new FormData(form).get('theme');
        next.settings.check_updates = new FormData(form).has('check_updates');
        const checkEntries = new FormData(form).has('check_entries');
        if (checkEntries !== (next.settings.entry_input?.check !== false)) (next.settings.entry_input ??= {}).check = checkEntries;
        next.settings.sync_minutes = document.querySelector('#sync-auto').checked ? Number(document.querySelector('#sync-minutes').value) : 0;
        if (!Number.isInteger(next.settings.sync_minutes) || next.settings.sync_minutes < (document.querySelector('#sync-auto').checked ? 1 : 0) || next.settings.sync_minutes > 1440) throw new Error('Интервал синхронизации: от 1 до 1440 минут, либо только вручную.');
        await persist(next, true);
        if (previousInterval !== next.settings.sync_minutes) syncSchedule.reset(next.settings.sync_minutes);
        state.record = await putVault({ ...state.record, name: next.settings.vault_name });
        document.documentElement.dataset.theme = next.settings.theme === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : next.settings.theme;
        await refreshRecent(); closeModal(); workspace(); toast('Настройки сохранены');
      }
    });
  });
  document.querySelector('#file-input').addEventListener('change', e => { const file = e.target.files[0]; e.target.value = ''; safe(() => importFile(file)); });
  function checkIdle() {
    if (!state.doc || state.view === 'locking' || state.lockRequested || Date.now() - lastActivity < state.doc.settings.lock_minutes * 60000) return;
    if (state.busy) { pauseDrive(); state.lockRequested = true; if (modal.open) closeModal(); }
    else void safe(lock);
  }
  for (const name of ['pointerdown', 'keydown', 'wheel']) document.addEventListener(name, () => {
    // Check the deadline before resetting activity, including after background throttling.
    checkIdle(); lastActivity = Date.now();
  }, { passive: true });
  window.addEventListener('beforeunload', e => { if (state.dirty || state.busy || state.record?.filePending || state.record?.cloudPending) { e.preventDefault(); e.returnValue = ''; } });
  setInterval(checkIdle, 1000);
  async function checkRemoteChanges(token) {
    const transport = await driveTransport(), remote = await transport.fetch();
    requireSyncVault(token);
    const seen = state.doc.sync?.seen || {};
    let changed = false;
    for (const item of remote) if (seen[item.id]?.digest !== await hash(item.blob)) { changed = true; break; }
    if (!changed) { remoteCheckDeclined = false; return; }
    let choice;
    let deferred = false;
    await syncCommit(token, async () => {
      if (state.dirty || modal.open) { remoteCheckPending = true; deferred = true; return; }
      let details = '<p>Не удалось прочитать сводку этой облачной версии.</p>';
      try {
        const changes = await rpc('sync-preview', { token: state.token, remote });
        details = changeList(changes);
      } catch {}
      choice = await ask('Облачная версия обновлена', 'На другом устройстве появились изменения. Использовать облачную версию? Локальные изменения будут объединены, конфликтующие варианты сохранятся для выбора.', [{value:'cancel',label:'Позже'}, {value:'cloud',label:'Использовать облачную версию',primary:true}], '<details class="sync-details"><summary>Дополнительно</summary>' + details + '</details>');
    });
    if (choice === undefined) return deferred;
    if (choice !== 'cloud') { remoteCheckDeclined = true; return; }
    await syncDrive(token, remote, transport);
  }
  function checkAutoSync() {
    if (startupChecks?.token === state.token && (!state.record?.drive || !connected())) {
      startupChecks.cloud = false;
      refreshStartupBadge();
    }
    if (syncJob || !state.doc || !state.record?.drive || !connected() || state.busy || state.dirty || modal.open || state.view !== 'workspace') return;
    if (remoteCheckPending) {
      remoteCheckPending = false;
      const checks = startupChecks;
      startDriveJob(async token => {
        let retry = false;
        try {
          retry = await checkRemoteChanges(token);
        } finally {
          if (checks?.token === token && !retry) {
            checks.cloud = false;
            refreshStartupBadge();
          }
        }
      });
      return;
    }
    if (remoteCheckDeclined) return;
    if (syncSchedule.due(syncMinutes(state.doc.settings))) startSync();
  }
  setInterval(checkAutoSync, 1000);
  // Returning to the tab checks elapsed inactivity; hiding it never locks immediately.
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !oauthPending) { checkIdle(); remoteCheckPending = true; } });
  window.addEventListener('focus', () => { if (!oauthPending) remoteCheckPending = true; });

  document.addEventListener('keydown', e => { if (e.key.toLowerCase() === 'l' && (e.ctrlKey || e.metaKey) && e.shiftKey && state.token) { e.preventDefault(); safe(lock); } });
  try { if (!crypto.subtle) throw new Error('Для шифрования нужен HTTPS или localhost.'); const loginResult = new URL(location.href).searchParams.get('google'); if (loginResult) history.replaceState(null, '', '/'); await initializeGoogleSession(GOOGLE_WEB_CLIENT_ID); await refreshRecent(); home(); if (loginResult === 'connected' && connected()) await listCloud(); else if (loginResult) toast('Вход Google не завершён. Повторите подключение; при ошибке адреса возврата проверьте настройки Web OAuth-клиента.'); }
  catch (e) { shell(`<section class="welcome"><h1>Не удалось открыть пространство</h1><p class="intro">${esc(e.message)}</p><button class="secondary" data-action="help">Как это работает</button></section>`); }

  let wheelInput = null;
  document.addEventListener('pointerdown', e => { wheelInput = e.target.matches('input[type=number]') ? e.target : null; }, true);
  document.addEventListener('focusout', e => { if (e.target === wheelInput) wheelInput = null; });
  document.addEventListener('wheel', e => {
    if (e.target.matches('input[type=number]') && (wheelInput !== e.target || document.activeElement !== e.target)) e.preventDefault();
  }, {passive:false});

  window.addEventListener('pm-background', () => {
    if (oauthPending) return;
    if (state.busy) { pauseDrive(); state.lockRequested = true; }
    else void safe(lock);
  });
  window.addEventListener('pm-resume', () => { checkIdle(); remoteCheckPending = true; });
  window.addEventListener('pm-back', () => {
    if (modal.open) { modal.dispatchEvent(new Event('cancel', {cancelable:true})); return; }
    if (state.selected || state.editingNew) void safe(actions['back-list']);
    else if (state.doc && !phoneHome) void safe(actions['phone-home']);
    else if (state.doc) void safe(lock);
    else androidVault?.closeApp();
  });
}

// The same module runs in the page and in its dedicated vault worker.
if (typeof document === 'undefined') {
  vaultRuntimeModule.installVaultWorker();
} else {
  await startApp();
}
