// Qoder Gateway 自定义编码与请求签名。
// 协议事实来源：公开协议参考实现，
// 已与该参考实现做差分验证（见 test/gateway/codec.test.js）。
// 私有协议随时可能漂移（计划文档 U3 风险），此模块是唯一允许知道这些细节的地方。
import { createHash } from "node:crypto";

const CUSTOM_ALPHABET = "_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!";
const STD_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const CUSTOM_PAD = "$";

// 两个字母表都只含 ASCII，按字节查表，避免逐字符创建数组和字符串。
function table(from: string, to: string) {
  const codes = new Uint8Array(128);
  for (let i = 0; i < from.length; i++) codes[from.charCodeAt(i)] = to.charCodeAt(i);
  return codes;
}
const S2C = table(STD_ALPHABET + "=", CUSTOM_ALPHABET + CUSTOM_PAD);
const C2S = table(CUSTOM_ALPHABET + CUSTOM_PAD, STD_ALPHABET + "=");

function translate(text: string, codes: Uint8Array) {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const code = codes[text.charCodeAt(i)];
    if (!code) throw new Error("char out of custom alphabet: " + JSON.stringify(text[i]));
    bytes[i] = code;
  }
  return Buffer.from(bytes.buffer).toString("ascii");
}

// b64 字符重排：a = n/3，结果 = 尾段 + 中段 + 头段。encode/decode 同一置换（自逆）。
function rearrange(str: string): string {
  const n = str.length;
  const a = Math.floor(n / 3);
  return str.slice(n - a) + str.slice(a, n - a) + str.slice(0, a);
}

export function encode(plaintext: Buffer | string): string {
  const bytes = typeof plaintext === "string" ? Buffer.from(plaintext) : plaintext;
  return translate(rearrange(bytes.toString("base64")), S2C);
}

export function decode(encoded: string): Buffer {
  return Buffer.from(rearrange(translate(encoded, C2S)), "base64");
}

export const APPCODE = "cosy";
// 参考实现默认值 base64("war, war never changes")；可用环境变量覆盖。
const DEFAULT_SECRET = "d2FyLCB3YXIgbmV2ZXIgY2hhbmdlcw==";

export function md5Hex(text: string): string {
  return createHash("md5").update(text, "utf8").digest("hex");
}

// 认证类请求签名：MD5("cosy&<secret>&<date>")，date 为 RFC1123 GMT。
export function signAuthDate(date: string, secret = DEFAULT_SECRET): string {
  return md5Hex(`${APPCODE}&${secret}&${date}`);
}

export function rfc1123Now(): string {
  return new Date().toUTCString();
}
