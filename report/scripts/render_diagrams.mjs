import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withHeadlessChrome } from "./chrome_utils.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const BASE_CSS = `
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    background: #ffffff;
    font-family: "Segoe UI", -apple-system, BlinkMacSystemFont, Roboto, Arial, sans-serif;
    color: #000000;
    -webkit-font-smoothing: antialiased;
  }
  #canvas {
    display: inline-block;
    background: #ffffff;
    padding: 20px 24px;
  }
  .mono {
    font-family: "Consolas", "Cascadia Code", monospace;
    font-size: 0.92em;
  }
`;

export function wrapHtml(body, width = 1120) {
  return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<style>${BASE_CSS}</style>
</head>
<body>
  <div id="canvas"><div style="width:${width}px">${body}</div></div>
</body>
</html>`;
}

/** Render an array of diagram definitions { name, body, width, scale } to high-DPI PNGs. */
export async function renderDiagrams(diagrams, imagesDir = path.resolve(__dirname, "../images")) {
  fs.mkdirSync(imagesDir, { recursive: true });
  await withHeadlessChrome("report-diagram-", async (cdp, userDataDir) => {
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");

    for (const d of diagrams) {
      const tmpHtml = path.join(userDataDir, `${d.name}.html`);
      fs.writeFileSync(tmpHtml, wrapHtml(d.body, d.width ?? 1120), "utf8");
      const fileUrl = pathToFileURL(tmpHtml).href;
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: (d.width ?? 1120) + 120,
        height: 1800,
        deviceScaleFactor: d.scale ?? 2,
        mobile: false,
      });
      await cdp.send("Page.navigate", { url: fileUrl });
      await new Promise((r) => setTimeout(r, 150));

      const evalRes = await cdp.send("Runtime.evaluate", {
        expression: `(() => {
          const el = document.getElementById('canvas');
          const r = el.getBoundingClientRect();
          return { x: r.left, y: r.top, width: Math.ceil(r.width), height: Math.ceil(r.height) };
        })()`,
        returnByValue: true,
      });
      const rect = evalRes.result.value;
      const shot = await cdp.send("Page.captureScreenshot", {
        format: "png",
        clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 },
      });
      const outPath = path.join(imagesDir, `${d.name}.png`);
      fs.writeFileSync(outPath, Buffer.from(shot.data, "base64"));
      console.log(`Rendered ${d.name}.png (${rect.width}x${rect.height} @${d.scale ?? 2}x)`);
    }
  });
}

function parseArgs(argv) {
  let target = null;
  let specPath = process.env.DIAGRAMS_SPEC || null;
  let outDir = process.env.IMAGES_DIR || path.resolve(__dirname, "../images");

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--spec" && argv[i + 1]) {
      specPath = argv[++i];
    } else if (arg === "--out" && argv[i + 1]) {
      outDir = argv[++i];
    } else if (!arg.startsWith("-") && !target) {
      target = arg;
    }
  }

  if (!specPath) {
    const candidates = [
      path.join(__dirname, "diagrams_spec.mjs"),
      path.resolve(__dirname, "../diagrams_spec.mjs"),
    ];
    specPath = candidates.find((p) => fs.existsSync(p));
  }
  if (!specPath || !fs.existsSync(specPath)) {
    throw new Error("Could not find diagrams_spec.mjs. Pass --spec <path> or place diagrams_spec.mjs in report/.");
  }
  return { target, specPath: path.resolve(specPath), outDir: path.resolve(outDir) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { target, specPath, outDir } = parseArgs(process.argv.slice(2));
  const { DIAGRAMS } = await import(pathToFileURL(specPath).href);
  const list = target ? DIAGRAMS.filter((d) => d.name === target) : DIAGRAMS;
  if (list.length === 0) {
    console.error("No matching diagram:", target);
    process.exit(1);
  }
  await renderDiagrams(list, outDir);
}
