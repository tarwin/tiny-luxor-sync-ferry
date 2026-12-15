// Ferry end-to-end encryption for what goes to the cloud. The local SQLite file stays as it is.
//
// Recovery phrase: 12 BIP39 words (128 random bits + 4-bit checksum), like a wallet seed phrase.
// Keys: BIP39 seed (PBKDF2-HMAC-SHA512, 2048 rounds) -> HKDF-SHA256 -> an AES-256-GCM key for data
// and an HMAC-SHA256 key for naming image files in the cloud.
//
// Cloud row values are "f1:" + base64(iv || ciphertext). The row id is bound in as associated data,
// so the cloud can't swap one row's contents into another. Image files are encrypted the same way
// and stored under HMAC(hash) so the cloud can't tell whether it holds a known image.
import { WORDS } from './bip39-english.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const subtle = crypto.subtle;
const PREFIX = 'f1:';
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');

function toB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// ---------- phrase ----------

async function checksumBits(entropy) {
  const h = new Uint8Array(await subtle.digest('SHA-256', entropy));
  return h[0] >> 4; // 128-bit entropy -> 4 checksum bits
}

export async function newPhrase() {
  const entropy = crypto.getRandomValues(new Uint8Array(16));
  let bits = '';
  for (const b of entropy) bits += b.toString(2).padStart(8, '0');
  bits += (await checksumBits(entropy)).toString(2).padStart(4, '0');
  const words = [];
  for (let i = 0; i < 12; i++) words.push(WORDS[parseInt(bits.slice(i * 11, i * 11 + 11), 2)]);
  return words.join(' ');
}

// Accepts full words or their first four letters (unique in BIP39), any spacing or case.
// Returns the canonical phrase, or throws with a message a person can act on.
export async function checkPhrase(input) {
  const parts = String(input ?? '').toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean);
  if (parts.length !== 12) throw new Error(`A recovery phrase has 12 words; this has ${parts.length}.`);
  const words = parts.map((p, i) => {
    const w = WORDS.includes(p) ? p : (p.length >= 4 ? WORDS.find((x) => x.startsWith(p.slice(0, 4))) : null);
    if (!w) throw new Error(`Word ${i + 1} ("${p}") is not a recovery-phrase word.`);
    return w;
  });
  let bits = '';
  for (const w of words) bits += WORDS.indexOf(w).toString(2).padStart(11, '0');
  const entropy = new Uint8Array(16);
  for (let i = 0; i < 16; i++) entropy[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  if (parseInt(bits.slice(128), 2) !== await checksumBits(entropy)) {
    throw new Error('Those words don’t form a valid phrase. Check each word and their order.');
  }
  return words.join(' ');
}

// ---------- keys ----------

export async function deriveKeys(phrase) {
  const base = await subtle.importKey('raw', enc.encode(phrase.normalize('NFKD')), 'PBKDF2', false, ['deriveBits']);
  const seed = await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-512', salt: enc.encode('mnemonic'), iterations: 2048 }, base, 512);
  const ikm = await subtle.importKey('raw', seed, 'HKDF', false, ['deriveKey', 'deriveBits']);
  const hkdf = (info) => ({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode('ferry'), info: enc.encode(info) });
  const aes = await subtle.deriveKey(hkdf('ferry v1 aes'), ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const names = await subtle.deriveKey(hkdf('ferry v1 names'), ikm, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
  // A short public id for the phrase, so you can see two desktops use the same one.
  const id = hex(await subtle.deriveBits(hkdf('ferry v1 id'), ikm, 32)).replace(/(.{4})(.{4})/, '$1-$2');
  return { aes, names, id };
}

// ---------- data ----------

async function seal(keys, bytes, aad) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, keys.aes, bytes));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return out;
}

async function open(keys, sealed, aad) {
  return new Uint8Array(await subtle.decrypt(
    { name: 'AES-GCM', iv: sealed.subarray(0, 12), additionalData: enc.encode(aad) }, keys.aes, sealed.subarray(12)));
}

export async function encryptValue(keys, id, value) {
  if (value == null) return value; // deletions carry no content
  return PREFIX + toB64(await seal(keys, enc.encode(value), `ferry-row:${id}`));
}

export async function decryptValue(keys, id, value) {
  if (value == null) return value;
  if (!String(value).startsWith(PREFIX)) throw new Error('unencrypted row in the cloud');
  return dec.decode(await open(keys, fromB64(value.slice(PREFIX.length)), `ferry-row:${id}`));
}

export const encryptBlob = (keys, hash, bytes) => seal(keys, bytes, `ferry-blob:${hash}`);
export const decryptBlob = (keys, hash, sealed) => open(keys, sealed, `ferry-blob:${hash}`);

export async function blobName(keys, hash) {
  return hex(await subtle.sign('HMAC', keys.names, enc.encode(`ferry-blob:${hash}`)));
}

// A small encrypted marker kept in the cloud: a desktop with another phrase can't open it,
// so it is stopped before it pushes anything.
const CHECK = 'ferry-keycheck-v1';
export const makeKeycheck = (keys) => seal(keys, enc.encode(CHECK), 'ferry-keycheck');
export async function verifyKeycheck(keys, sealed) {
  try { return dec.decode(await open(keys, sealed, 'ferry-keycheck')) === CHECK; } catch { return false; }
}
