"use strict";
// MAA/OpenCV saves non-interlaced, 8-bit debug frames. Validate the whole
// stream, including CRCs, decompressed row lengths and the very last byte.
const { crc32, inflateSync } = require("node:zlib");
const signature = Buffer.from("89504e470d0a1a0a", "hex");

function check(valid) {
  if (!valid) throw Error("invalid PNG");
}
function validateFrame(raw) {
  check(raw.subarray(0, 8).equals(signature));
  const chunks = [];
  let offset = 8, stride, height, ended = false;
  for (let i = 0; i < 2048 && offset + 12 <= raw.length; i++) {
    const length = raw.readUInt32BE(offset);
    const start = offset + 8, end = start + length;
    check(end + 4 <= raw.length);
    const type = raw.toString("latin1", offset + 4, start);
    check(crc32(raw.subarray(offset + 4, end)) === raw.readUInt32BE(end));
    offset = end + 4;
    if (i === 0) {
      check(type === "IHDR" && length === 13);
      const width = raw.readUInt32BE(start);
      height = raw.readUInt32BE(start + 4);
      const channels = [1, 0, 3, 0, 2, 0, 4][raw[start + 9]];
      check(width && height && width <= 8192 && height <= 8192 && channels);
      check(raw[start + 8] === 8 && raw.readUIntBE(start + 10, 3) === 0);
      stride = 1 + width * channels;
      check(stride * height <= 48 * 1024 * 1024);
    } else if (type === "IDAT") {
      chunks.push(raw.subarray(start, end));
    } else if (type === "IEND") {
      check(length === 0 && offset === raw.length && chunks.length);
      ended = true;
      break;
    } else {
      // Only fixed-size colour and physical metrics before the image data.
      check(!chunks.length && ({gAMA:4, cHRM:32, sRGB:1, pHYs:9})[type] === length);
    }
  }
  check(ended);
  const data = Buffer.concat(chunks);
  const { buffer, engine } = inflateSync(data, { maxOutputLength: stride * height, info: true });
  check(engine.bytesWritten === data.length && buffer.length === stride * height);
  for (let i = 0; i < buffer.length; i += stride) check(buffer[i] <= 4);
}
module.exports = { validateFrame };
