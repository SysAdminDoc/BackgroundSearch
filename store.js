// Reads and saves synced settings.
// Browsers refuse to sync a single item over 8 KB, so a long list is saved in numbered parts: "customEngines",
// "customEngines.2", "customEngines.3". A short list is stored the way it always was, and an older version of the
// extension on another computer still finds the first part where it expects it.

const PART_BYTES = 7000; // Browsers count some characters as more than they take up here, so leave some room.

function bytesOf(value) {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

async function readSynced(area, defaults) {
  const stored = await area.get(null);
  const settings = {};
  for (const [key, fallback] of Object.entries(defaults)) {
    let value = key in stored ? stored[key] : structuredClone(fallback);
    let n = 2;
    for (; stored[`${key}.${n}`]; n++) {
      const part = stored[`${key}.${n}`];
      value = Array.isArray(part) ? [...value, ...part] : { ...value, ...part };
    }
    if (Array.isArray(value)) value = value.filter(Boolean); // One damaged entry must not stop everything else.
    // Two computers that changed a list before they synced can each supply a part, with an entry in both.
    if (n > 2 && Array.isArray(value)) value = [...new Map(value.map((entry) => [entry.id || JSON.stringify(entry), entry])).values()];
    settings[key] = value;
  }
  return settings;
}

async function writeSynced(area, settings) {
  const stored = await area.get(null);
  const items = {};
  for (const [key, value] of Object.entries(settings)) {
    const parts = value && typeof value === "object" ? splitIntoParts(value) : [value];
    parts.forEach((part, i) => { items[i ? `${key}.${i + 1}` : key] = part; });
    // Empty what a longer list left behind, in the same write, so nothing that was deleted comes back.
    for (let n = parts.length + 1; `${key}.${n}` in stored; n++) items[`${key}.${n}`] = Array.isArray(value) ? [] : {};
  }
  await area.set(items);
}

function splitIntoParts(value) {
  const isList = Array.isArray(value);
  const parts = [isList ? [] : {}];
  let size = 0;
  for (const entry of isList ? value : Object.entries(value)) {
    const bytes = bytesOf(entry) + 1;
    if (size && size + bytes > PART_BYTES) { parts.push(isList ? [] : {}); size = 0; }
    if (isList) parts.at(-1).push(entry);
    else parts.at(-1)[entry[0]] = entry[1];
    size += bytes;
  }
  return parts;
}
