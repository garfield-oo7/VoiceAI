const EXIF_IFD = 0x8769;
const GPS_IFD = 0x8825;
const DATE_TIME = 0x0132;
const DATE_TIME_ORIGINAL = 0x9003;
const DATE_TIME_DIGITIZED = 0x9004;
const OFFSET_TIME_ORIGINAL = 0x9011;
const GPS = { latRef: 1, lat: 2, lonRef: 3, lon: 4 };
const TYPE_SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };
const EXIF_DATE = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/;
const OFFSET = /^[+-]\d{2}:\d{2}$/;

/** Tags of one IFD in a TIFF block: tag → { type, count, at } where `at` is where the value starts. */
function readIfd(tiff, offset, u16, u32) {
  const tags = new Map();
  if (offset < 8 || offset + 2 > tiff.length) return tags;
  const count = u16(offset);
  for (let i = 0; i < count; i++) {
    const entry = offset + 2 + i * 12;
    if (entry + 12 > tiff.length) break;
    const type = u16(entry + 2);
    const values = u32(entry + 4);
    const size = (TYPE_SIZES[type] ?? 1) * values;
    const at = size <= 4 ? entry + 8 : u32(entry + 8);
    if (at + size <= tiff.length) tags.set(u16(entry), { type, count: values, at });
  }
  return tags;
}

function parseTiff(tiff) {
  const little = tiff.toString("latin1", 0, 2) === "II";
  if (!little && tiff.toString("latin1", 0, 2) !== "MM") return { takenAt: null, gps: null };
  const u16 = (at) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const u32 = (at) => (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
  const ascii = (tag) => (tag?.type === 2 ? tiff.toString("latin1", tag.at, tag.at + tag.count).replace(/\0.*$/s, "").trim() : null);
  const rationals = (tag) => (tag?.type === 5
    ? Array.from({ length: tag.count }, (_, i) => u32(tag.at + i * 8) / (u32(tag.at + i * 8 + 4) || NaN))
    : []);

  const ifd0 = readIfd(tiff, u32(4), u16, u32);
  const pointer = (tag) => (ifd0.has(tag) ? u32(ifd0.get(tag).at) : 0);
  const exif = readIfd(tiff, pointer(EXIF_IFD), u16, u32);
  const gpsTags = readIfd(tiff, pointer(GPS_IFD), u16, u32);

  let takenAt = null;
  const date = EXIF_DATE.exec(ascii(exif.get(DATE_TIME_ORIGINAL)) ?? ascii(exif.get(DATE_TIME_DIGITIZED)) ?? ascii(ifd0.get(DATE_TIME)) ?? "");
  if (date && date[1] !== "0000") {
    const offset = ascii(exif.get(OFFSET_TIME_ORIGINAL));
    takenAt = `${date[1]}-${date[2]}-${date[3]}T${date[4]}:${date[5]}:${date[6]}${OFFSET.test(offset ?? "") ? offset : ""}`;
  }

  let gps = null;
  const degrees = (value, ref, negative) => {
    const [d, m = 0, s = 0] = rationals(gpsTags.get(value));
    const sign = ascii(gpsTags.get(ref))?.toUpperCase() === negative ? -1 : 1;
    return sign * (d + m / 60 + s / 3600);
  };
  const lat = degrees(GPS.lat, GPS.latRef, "S");
  const lon = degrees(GPS.lon, GPS.lonRef, "W");
  if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && (lat || lon)) {
    gps = { lat: Math.round(lat * 1e6) / 1e6, lon: Math.round(lon * 1e6) / 1e6 };
  }
  return { takenAt, gps };
}

/** When and where a JPEG was taken, from its Exif block: { takenAt: local ISO time or null, gps: { lat, lon } or null }. */
export function readExif(jpeg) {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return { takenAt: null, gps: null };
  for (let at = 2; at + 4 <= jpeg.length && jpeg[at] === 0xff;) {
    const marker = jpeg[at + 1];
    if (marker === 0xda || marker === 0xd9) break;
    const size = jpeg.readUInt16BE(at + 2);
    if (marker === 0xe1 && jpeg.toString("latin1", at + 4, at + 10) === "Exif\0\0") {
      try {
        return parseTiff(jpeg.subarray(at + 10, at + 2 + size));
      } catch {
        break;
      }
    }
    at += 2 + size;
  }
  return { takenAt: null, gps: null };
}
