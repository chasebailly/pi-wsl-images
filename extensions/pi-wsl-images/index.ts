import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

function readWindowsClipboardImagePng(): Buffer | null {
	const script = [
		"Add-Type -AssemblyName System.Windows.Forms",
		"Add-Type -AssemblyName System.Drawing",
		"$img = [System.Windows.Forms.Clipboard]::GetImage()",
		"if (-not $img) { exit 2 }",
		"$ms = New-Object System.IO.MemoryStream",
		"$img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)",
		"[Convert]::ToBase64String($ms.ToArray())",
	].join("; ");

	try {
		const result = spawnSync(
			"powershell.exe",
			["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-Command", script],
			{
				encoding: "utf8",
				timeout: 10000,
				maxBuffer: 64 * 1024 * 1024,
			},
		);

		if (result.status !== 0) return null;
		const base64 = (result.stdout ?? "").trim();
		if (!base64) return null;
		return Buffer.from(base64, "base64");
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

async function pasteWindowsClipboardImage(
	ctx: ExtensionContext | ExtensionCommandContext,
	placeholders: Map<string, string>,
	nextImageNumber: { value: number },
	options?: { notifyOnEmpty?: boolean; notifyOnSuccess?: boolean },
): Promise<boolean> {
	if (!isWsl()) return false;

	const bytes = readWindowsClipboardImagePng();
	if (!bytes || bytes.length === 0) {
		if (options?.notifyOnEmpty) {
			ctx.ui.notify("No image found in the Windows clipboard", "warning");
		}
		return false;
	}

	const filePath = writeTempImage(bytes);
	const placeholder = `[Image #${nextImageNumber.value++}]`;
	placeholders.set(placeholder, filePath);
	ctx.ui.pasteToEditor(placeholder);

	if (options?.notifyOnSuccess) {
		ctx.ui.notify(`Pasted ${placeholder}`, "info");
	}
	return true;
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
		if (this.keybindings.matches(data, "app.clipboard.pasteImage") || matchesKey(data, "alt+v")) {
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
			await pasteWindowsClipboardImage(ctx, placeholders, nextImageNumber, {
				notifyOnEmpty: true,
				notifyOnSuccess: true,
			});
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
