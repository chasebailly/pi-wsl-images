# pi-wsl-images

Project-local pi extension that makes **Alt+V** in **pi running inside WSL** pull an image from the **Windows clipboard**, write it to a temp `.png`, and insert a placeholder like `[Image #1]` into the pi editor.
It overrides pi's built-in image-paste behavior at the editor level, so it avoids shortcut-conflict warnings.

## Install / use

This repo uses pi's project-local auto-discovery:

- extension path: `.pi/extensions/pi-wsl-images/index.ts`

Run pi from this folder, then use:

- `Alt+V` to paste a Windows clipboard image into pi as `[Image #n]`
- `/wsl-paste-image` to test the pipeline manually
- `/reload` after editing the extension

## Notes

- Intended for **WSL** only
- Uses `powershell.exe` to read the native Windows clipboard
- Writes images to the WSL temp directory as `.png`
- Replaces `[Image #n]` placeholders with the real temp image paths at submit time
- If `Alt+V` does not reach pi in your terminal, use `/wsl-paste-image` first to verify the clipboard pipeline
