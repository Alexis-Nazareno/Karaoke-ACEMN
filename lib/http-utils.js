const MAX_JSON_BODY_BYTES = 1024;

function parseJsonBody(value) {
  if (Buffer.isBuffer(value)) {
    if (value.length > MAX_JSON_BODY_BYTES) return null;
    value = value.toString('utf8');
  }

  if (typeof value === 'string') {
    if (Buffer.byteLength(value, 'utf8') > MAX_JSON_BODY_BYTES) return null;
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  } else if (value && typeof value === 'object' && !Array.isArray(value)) {
    let serialized;
    try {
      serialized = JSON.stringify(value);
    } catch {
      return null;
    }
    if (Buffer.byteLength(serialized, 'utf8') > MAX_JSON_BODY_BYTES) return null;
  }

  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

async function readJsonBody(request) {
  if (request.body !== undefined) return parseJsonBody(request.body);

  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_JSON_BODY_BYTES) return null;
    chunks.push(buffer);
  }
  return parseJsonBody(Buffer.concat(chunks));
}

module.exports = { readJsonBody };
