import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
	CustomEditor,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";

function isWsl(env: NodeJS.ProcessEnv = process.env): boolean {
	if (env.WSL_DISTRO_NAME || env.WSLENV) return true;
	try {
		const version = spawnSync("sh", ["-lc", "cat /proc/version"], {
			encoding: "utf8",
			timeout: 1000,
		});
		return /microsoft|wsl/i.test(version.stdout ?? "");
	} catch {
		return false;
	}
}

/**
 * Probe the Windows clipboard and return everything a paste could want.
 *
 * `bitmap` covers screenshots (Win+Shift+S, Snipping Tool, browser image copy)
 * and `fileDrop` covers files copied in Explorer. A single PowerShell round trip
 * reports both so we never pay for two process spawns.
 */
interface ClipboardProbe {
	bytes: Buffer | null;
	fileDropPaths: string[];
	text: string | null;
}

/**
 * PowerShell tags each section so one invocation can carry all four payloads.
 * Payloads go out as base64 (stdout is line-oriented, so no binary). That
 * sidesteps console code page mangling, which corrupts non-ASCII UTF-8 and
 * Windows paths when piped raw.
 */
const CLIPBOARD_PROBE_SCRIPT = [
	"$ErrorActionPreference = 'Stop'",
	"Add-Type -AssemblyName System.Windows.Forms",
	"Add-Type -AssemblyName System.Drawing",
	"$out = [System.Collections.Generic.List[string]]::new()",
	// --- bitmap ---
	"try { $img = [System.Windows.Forms.Clipboard]::GetImage() } catch { $img = $null }",
	"if ($img) {",
	"  $ms = New-Object System.IO.MemoryStream",
	"  $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)",
	"  $out.Add('IMG:' + [Convert]::ToBase64String($ms.ToArray()))",
	"}",
	// --- raw PNG stream ---
	// Some apps (and some Win+V history entries) publish only the 'PNG' format
	// instead of a GDI bitmap, so `Clipboard::GetImage()` returns null and the
	// bitmap branch above misses it. `GetData('PNG')` may hand back either a
	// Stream or a byte[]; both are normalised through a MemoryStream.
	"try { $png = [System.Windows.Forms.Clipboard]::GetData('PNG') } catch { $png = $null }",
	"if ($png) {",
	"  $pms = New-Object System.IO.MemoryStream",
	"  if ($png -is [System.IO.Stream]) { $png.Position = 0; $png.CopyTo($pms) } else { $pms.Write($png, 0, $png.Length) }",
	"  $pb = $pms.ToArray()",
	"  if ($pb.Length -gt 8 -and $pb[0] -eq 0x89 -and $pb[1] -eq 0x50 -and $pb[2] -eq 0x4e -and $pb[3] -eq 0x47) {",
	"    $out.Add('PNG:' + [Convert]::ToBase64String($pb))",
	"  }",
	"}",
	// --- file drop list ---
	"try { $files = [System.Windows.Forms.Clipboard]::GetFileDropList() } catch { $files = $null }",
	"if ($files -and $files.Count -gt 0) {",
	"  foreach ($f in $files) {",
	"    $b = [System.Text.Encoding]::UTF8.GetBytes([string]$f)",
	"    $out.Add('FILE:' + [Convert]::ToBase64String($b))",
	"  }",
	"}",
	// --- plain text ---
	"try { $t = [System.Windows.Forms.Clipboard]::GetText() } catch { $t = $null }",
	"if ($t) {",
	"  $tb = [System.Text.Encoding]::UTF8.GetBytes([string]$t)",
	"  $out.Add('TEXT:' + [Convert]::ToBase64String($tb))",
	"}",
	"$out -join \"`n\"",
].join("; ");

function probeWindowsClipboard(): ClipboardProbe {
	const empty: ClipboardProbe = { bytes: null, fileDropPaths: [], text: null };
	let stdout = "";
	try {
		const result = spawnSync(
			"powershell.exe",
			["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-Command", CLIPBOARD_PROBE_SCRIPT],
			{
				encoding: "utf8",
				timeout: 10000,
				maxBuffer: 64 * 1024 * 1024,
			},
		);
		// Even on a non-zero exit, a partial stdout can still carry usable sections.
		stdout = result.stdout ?? "";
	} catch {
		return empty;
	}
	if (!stdout.trim()) return empty;

	let bitmapBytes: Buffer | null = null;
	let pngBytes: Buffer | null = null;
	const probe: ClipboardProbe = { bytes: null, fileDropPaths: [], text: null };
	for (const rawLine of stdout.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const sep = line.indexOf(":");
		if (sep <= 0) continue;
		const tag = line.slice(0, sep);
		const payload = line.slice(sep + 1);
		if (!payload) continue;
		let decoded: Buffer;
		try {
			decoded = Buffer.from(payload, "base64");
		} catch {
			continue;
		}
		if (tag === "IMG") {
			if (!bitmapBytes && decoded.length > 0) bitmapBytes = decoded;
		} else if (tag === "PNG") {
			if (!pngBytes && decoded.length > 0) pngBytes = decoded;
		} else if (tag === "FILE") {
			const path = decoded.toString("utf8").trim();
			if (path) probe.fileDropPaths.push(path);
		} else if (tag === "TEXT") {
			if (probe.text === null) probe.text = decoded.toString("utf8");
		}
	}
	// The 'PNG' payload is the original lossless bytes, so it wins over a bitmap
	// that `GetImage()` may have already flattened onto a white background.
	probe.bytes = pngBytes ?? bitmapBytes;
	return probe;
}

const SIMPLE_IMAGE_FILE_RE = /\.(png|jpe?g|gif|webp)$/i;

/**
 * Convert a Windows path from the clipboard file list into a WSL path.
 * `wslpath` only works on existing paths, so callers must have confirmed existence.
 */
function windowsPathToWsl(winPath: string): string | null {
	try {
		const result = spawnSync("wslpath", ["-u", winPath], {
			encoding: "utf8",
			timeout: 3000,
		});
		if (result.status !== 0) return null;
		return (result.stdout ?? "").trim() || null;
	} catch {
		return null;
	}
}

const IMAGE_TYPE_SNIFF_BYTES = 4100;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function startsWithBytes(buf: Uint8Array, bytes: number[]): boolean {
	if (buf.length < bytes.length) return false;
	return bytes.every((b, i) => buf[i] === b);
}

function startsWithAscii(buf: Uint8Array, offset: number, text: string): boolean {
	if (buf.length < offset + text.length) return false;
	for (let i = 0; i < text.length; i++) {
		if (buf[offset + i] !== text.charCodeAt(i)) return false;
	}
	return true;
}

/**
 * Synchronous magic-byte check mirroring pi's own image sniffer.
 *
 * This must stay synchronous: `ctx.ui.pasteToEditor()` only triggers a repaint if it
 * runs in the same tick as the keypress. Awaiting an async file read defers the insert
 * past that repaint, so the editor keeps its text but the screen stays stale.
 */
function isSupportedImageFile(filePath: string): boolean {
	let buf: Buffer;
	try {
		const fd = readFileSync(filePath);
		buf = fd.subarray(0, IMAGE_TYPE_SNIFF_BYTES);
	} catch {
		return false;
	}
	// JPEG (reject JPEG-LS, which pi's pipeline does not accept)
	if (startsWithBytes(buf, [0xff, 0xd8, 0xff])) return buf[3] !== 0xf7;
	// PNG: signature + IHDR first chunk, and not an animated APNG
	if (startsWithBytes(buf, PNG_SIGNATURE)) {
		if (!(buf.length >= 16 && buf.readUInt32BE(8) === 13 && startsWithAscii(buf, 12, "IHDR"))) {
			return false;
		}
		return !startsWithAscii(buf, 37, "acTL");
	}
	if (startsWithAscii(buf, 0, "GIF")) return true;
	if (startsWithAscii(buf, 0, "RIFF") && startsWithAscii(buf, 8, "WEBP")) return true;
	if (startsWithAscii(buf, 0, "BM")) return true;
	return false;
}

/** Reject directories and anything that is not a supported image. */
function resolveImageFileToWslPath(candidate: string): string | null {
	let wslPath: string;
	if (/^[A-Za-z]:[\\/]/.test(candidate) || candidate.startsWith("\\\\")) {
		const converted = windowsPathToWsl(candidate);
		if (!converted) return null;
		wslPath = converted;
	} else {
		wslPath = candidate;
	}

	try {
		if (!statSync(wslPath).isFile()) return null;
	} catch {
		return null;
	}

	// Cheap gate first: the extension whitelist avoids reading obviously
	// non-image files, then the magic bytes verify the rest.
	if (SIMPLE_IMAGE_FILE_RE.test(wslPath)) return wslPath;
	return isSupportedImageFile(wslPath) ? wslPath : null;
}

/**
 * Prefer a real image file over a bitmap copy when both are present.
 * Copying a transparent PNG through `Clipboard::GetImage()` flattens it to a
 * white/black-backed bitmap, so the original file is the higher-fidelity source.
 * The file is copied into tmp because the source may be edited or deleted before
 * the model reads it, and a stable snapshot keeps the placeholder valid.
 */
function importImageFile(wslPath: string): string | null {
	try {
		const ext = (wslPath.match(SIMPLE_IMAGE_FILE_RE)?.[1] ?? "png").toLowerCase();
		const dest = join(tmpdir(), `pi-wsl-clipboard-${randomUUID()}.${ext}`);
		copyFileSync(wslPath, dest);
		return dest;
	} catch {
		return null;
	}
}

function writeTempImage(bytes: Buffer): string {
	const filePath = join(tmpdir(), `pi-wsl-clipboard-${randomUUID()}.png`);
	writeFileSync(filePath, bytes);
	return filePath;
}

function replaceImagePlaceholders(text: string, placeholders: Map<string, string>): string {
	let next = text;
	for (const [placeholder, filePath] of placeholders) {
		next = next.split(placeholder).join(filePath);
	}
	return next;
}

type PasteOutcome = "image" | "text" | "empty" | "unsupported";

async function pasteWindowsClipboardImage(
	ctx: ExtensionContext | ExtensionCommandContext,
	placeholders: Map<string, string>,
	nextImageNumber: { value: number },
	options?: { notifyOnEmpty?: boolean; notifyOnSuccess?: boolean; notifyOnUnsupported?: boolean },
): Promise<PasteOutcome> {
	if (!isWsl()) return "empty";

	const probe = probeWindowsClipboard();

	// 1) A real image file wins: it preserves format and transparency.
	for (const candidate of probe.fileDropPaths) {
		const wslPath = resolveImageFileToWslPath(candidate);
		if (!wslPath) continue;
		const placeholder = `[Image #${nextImageNumber.value++}]`;
		const imported = importImageFile(wslPath);
		if (!imported) continue;
		// Keep this branch synchronous so the editor repaints on the same tick
		// as the keypress; see `isSupportedImageFile` for the reason.
		placeholders.set(placeholder, imported);
		ctx.ui.pasteToEditor(placeholder);
		if (options?.notifyOnSuccess) ctx.ui.notify(`Pasted ${placeholder}`, "info");
		return "image";
	}

	// 2) Fall back to the raw bitmap (screenshots land here).
	if (probe.bytes && probe.bytes.length > 0) {
		const filePath = writeTempImage(probe.bytes);
		const placeholder = `[Image #${nextImageNumber.value++}]`;
		placeholders.set(placeholder, filePath);
		ctx.ui.pasteToEditor(placeholder);
		if (options?.notifyOnSuccess) ctx.ui.notify(`Pasted ${placeholder}`, "info");
		return "image";
	}

	// 3) Text next, so a text copy behaves like a normal terminal paste.
	// The "input" hook expands placeholders, and a plain paste has none to expand.
	if (probe.text) {
		ctx.ui.pasteToEditor(probe.text);
		return "text";
	}

	// 4) Files exist but none are supported images (e.g. a PDF or a folder).
	if (probe.fileDropPaths.length > 0) {
		if (options?.notifyOnEmpty) {
			const names = probe.fileDropPaths.map((p) => basename(p.replace(/\\/g, "/"))).join(", ");
			ctx.ui.notify(`No image in the clipboard (found: ${names})`, "warning");
		}
		return "unsupported";
	}

	if (options?.notifyOnEmpty) {
		ctx.ui.notify("No image found in the Windows clipboard", "warning");
	}
	return "empty";
}

class WslClipboardEditor extends CustomEditor {
	constructor(
		tui: ConstructorParameters<typeof CustomEditor>[0],
		theme: ConstructorParameters<typeof CustomEditor>[1],
		keybindings: ConstructorParameters<typeof CustomEditor>[2],
		private readonly onPasteWindowsClipboardImage: () => Promise<void> | void,
	) {
		super(tui, theme, keybindings);
	}

	handleInput(data: string): void {
		// `keybindings` is private on CustomEditor, so reach it through a cast.
		// This mirrors the upstream extension and is the only way to honour a
		// user-remapped `app.clipboard.pasteImage` binding.
		const bindings = (this as unknown as { keybindings: { matches(data: string, key: string): boolean } })
			.keybindings;
		if (bindings?.matches(data, "app.clipboard.pasteImage") || matchesKey(data, "alt+v")) {
			void Promise.resolve(this.onPasteWindowsClipboardImage());
			return;
		}

		super.handleInput(data);
	}
}

export default function (pi: ExtensionAPI) {
	if (!isWsl()) return;

	const placeholders = new Map<string, string>();
	const nextImageNumber = { value: 1 };

	pi.registerCommand("wsl-paste-image", {
		description: "Paste an image from the Windows clipboard into the editor",
		handler: async (_args, ctx) => {
			const outcome = await pasteWindowsClipboardImage(ctx, placeholders, nextImageNumber, {
				notifyOnEmpty: true,
				notifyOnSuccess: true,
			});
			if (outcome === "text") ctx.ui.notify("No image found; pasted clipboard text instead", "info");
		},
	});

	pi.on("input", async (event) => {
		const transformed = replaceImagePlaceholders(event.text, placeholders);
		const hadPlaceholders = placeholders.size > 0;

		if (hadPlaceholders) {
			placeholders.clear();
			nextImageNumber.value = 1;
		}

		if (transformed === event.text) return { action: "continue" };
		return { action: "transform", text: transformed };
	});

	pi.on("session_start", async (_event, ctx) => {
		ctx.ui.setEditorComponent((tui, theme, keybindings) =>
			new WslClipboardEditor(tui, theme, keybindings, async () => {
				await pasteWindowsClipboardImage(ctx, placeholders, nextImageNumber, { notifyOnEmpty: true });
			}),
		);
	});
}
