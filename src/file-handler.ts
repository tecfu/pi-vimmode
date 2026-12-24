import { closeSync, openSync, readSync } from "node:fs";
import { extname } from "node:path";

/**
 * Files that are data rather than source: hand these to the operating
 * system's default application instead of opening them in the text editor.
 * An extension is more reliable than content here because formats such as
 * SVG, DXF and some 3D meshes are text on disk but drawings to the user.
 */
const DEFAULT_APP_EXTENSIONS = new Set([
  // Documents and drawings
  "pdf",
  "ps",
  "eps",
  "ai",
  "svg",
  "svgz",
  "dwg",
  "dxf",
  "odg",
  "doc",
  "docx",
  "odt",
  "rtf",
  "pages",
  "xls",
  "xlsx",
  "ods",
  "numbers",
  "ppt",
  "pptx",
  "odp",
  "key",
  "epub",
  "mobi",
  "azw3",
  // Images
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "ico",
  "tif",
  "tiff",
  "heic",
  "heif",
  "avif",
  "psd",
  "xcf",
  "raw",
  "cr2",
  "cr3",
  "nef",
  "dng",
  // Audio and video
  "mp3",
  "wav",
  "flac",
  "ogg",
  "oga",
  "opus",
  "m4a",
  "aac",
  "mp4",
  "m4v",
  "mkv",
  "mov",
  "avi",
  "webm",
  "wmv",
  "flv",
  "mpg",
  "mpeg",
  // Archives and packages
  "zip",
  "tar",
  "gz",
  "tgz",
  "bz2",
  "xz",
  "zst",
  "7z",
  "rar",
  "iso",
  "dmg",
  "deb",
  "rpm",
  "apk",
  "jar",
  // 3D/CAD and binary formats
  "stl",
  "step",
  "stp",
  "iges",
  "igs",
  "obj",
  "3mf",
  "blend",
  "gltf",
  "glb",
  "ply",
  "fbx",
  "fcstd",
  "sldprt",
  "sldasm",
  "exe",
  "dll",
  "so",
  "dylib",
  "bin",
  "o",
  "a",
  "class",
  "pyc",
  "wasm",
  "ttf",
  "otf",
  "woff",
  "woff2",
  "db",
  "sqlite",
  "sqlite3",
]);

const SAMPLE_BYTES = 8192;

function looksLikeText(sample: Uint8Array): boolean {
  if (sample.length === 0) return true;
  let control = 0;
  for (const byte of sample) {
    if (byte === 0) return false;
    if (byte < 9 || (byte > 13 && byte < 32) || byte === 127) control += 1;
  }
  return control / sample.length <= 0.1;
}

function readSample(path: string): Uint8Array | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.allocUnsafe(SAMPLE_BYTES);
    const total = readSync(fd, buffer, 0, SAMPLE_BYTES, 0);
    return buffer.subarray(0, total);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // File is already closed or unusable; treat as unreadable.
      }
    }
  }
}

/**
 * Whether a local file belongs to the operating system's default app.
 * Known data/document types and files whose content is binary go there;
 * text and source files stay with the configured editor.
 */
export function shouldUseDefaultApp(path: string): boolean {
  const extension = extname(path).slice(1).toLowerCase();
  if (DEFAULT_APP_EXTENSIONS.has(extension)) return true;
  const sample = readSample(path);
  return sample !== undefined && !looksLikeText(sample);
}
