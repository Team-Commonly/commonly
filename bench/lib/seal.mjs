// Results leave a public CI job sealed: only the holder of the private key can
// read them. The file starts with the length of the wrapped key.
import { constants, createCipheriv, createDecipheriv, generateKeyPairSync, privateDecrypt, publicEncrypt, randomBytes } from 'node:crypto';

const WRAP = { padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' };
const [IV, TAG] = [12, 16];

export const makeKeys = () => generateKeyPairSync('rsa', {
  modulusLength: 4096, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

export function seal(publicKey, bytes) {
  const key = randomBytes(32);
  const iv = randomBytes(IV);
  const wrapped = publicEncrypt({ key: publicKey, ...WRAP }, key);
  const size = Buffer.alloc(2);
  size.writeUInt16BE(wrapped.length);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return Buffer.concat([size, wrapped, iv, cipher.getAuthTag(), body]);
}

export function unseal(privateKey, sealed) {
  const at = 2 + sealed.readUInt16BE(0);
  const key = privateDecrypt({ key: privateKey, ...WRAP }, sealed.subarray(2, at));
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(at, at + IV));
  decipher.setAuthTag(sealed.subarray(at + IV, at + IV + TAG));
  return Buffer.concat([decipher.update(sealed.subarray(at + IV + TAG)), decipher.final()]);
}
