import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

// Explicitly injected fixture only; production uses Windows DPAPI exclusively.
const key = randomBytes(32);
export function testSecretCodec(mode, values) {
  return values.map((value) => {
    if (mode === 'protect') {
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
      const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
    }
    const data = Buffer.from(value, 'base64'), decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
  });
}
