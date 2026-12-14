import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withHeadlessChrome } from "./chrome_utils.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  let specPath = process.env.CAPTURE_SPEC || null;
  let outDir = process.env.IMAGES_DIR || path.resolve(__dirname, "../images");
  let baseUrl = process.env.UI_URL || null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--spec" && argv[i + 1]) specPath = argv[++i];
    else if (arg === "--out" && argv[i + 1]) outDir = argv[++i];
    else if (arg === "--url" && argv[i + 1]) baseUrl = argv[++i];
  }

  if (!specPath) {
    const candidates = [
      path.join(__dirname, "capture_spec.json"),
      path.resolve(__dirname, "../capture_spec.json"),
    ];
    specPath = candidates.find((p) => fs.existsSync(p));
  }
  if (!specPath || !fs.existsSync(specPath)) {
    throw new Error(
      'Could not find capture_spec.json. Pass --spec <file.json> with {"baseUrl": "...", "shots": [{"name": "...", "route": "..."}]}.',
    );
  }
  const raw = JSON.parse(fs.readFileSync(specPath, "utf8"));
  return {
    baseUrl: baseUrl || raw.baseUrl || "http://localhost:5173",
    shots: raw.shots || [],
    outDir: path.resolve(outDir),
  };
}

/** Capture full-page @2x PNG screenshots for each route defined in capture_spec.json. */
async function captureAll() {
  const { baseUrl, shots, outDir } = parseArgs(process.argv.slice(2));
  if (shots.length === 0) {
    console.log("No shots configured; nothing to capture.");
    return;
  }
  fs.mkdirSync(outDir, { recursive: true });

  await withHeadlessChrome(
    "report-capture-",
    async (cdp) => {
      await cdp.send("Page.enable");

      for (const s of shots) {
        const width = s.width ?? 1380;
        const height = s.height ?? 900;
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width,
          height,
          deviceScaleFactor: s.scale ?? 2,
          mobile: false,
        });
        await cdp.send("Page.navigate", { url: `${baseUrl}${s.route}` });

        const readyExpr =
          s.readyExpr ||
          `Boolean(document.querySelector('h1, main') && !document.querySelector('[role="progressbar"], .animate-pulse'))`;
        for (let w = 0; w < 25; w++) {
          await new Promise((r) => setTimeout(r, 250));
          const res = await cdp.send("Runtime.evaluate", {
            expression: readyExpr,
            returnByValue: true,
          });
          if (res.result.value) break;
        }
        await new Promise((r) => setTimeout(r, 300));

        if (s.prep) {
          await cdp.send("Runtime.evaluate", { expression: s.prep });
          await new Promise((r) => setTimeout(r, 250));
        }

        const evalRes = await cdp.send("Runtime.evaluate", {
          expression: `(() => {
            const h = Math.max(document.documentElement.scrollHeight, document.body.scrollHeight, 760);
            return { width: ${width}, height: Math.ceil(h) };
          })()`,
          returnByValue: true,
        });
        const size = evalRes.result.value;

        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width: size.width,
          height: size.height,
          deviceScaleFactor: s.scale ?? 2,
          mobile: false,
        });
        await new Promise((r) => setTimeout(r, 150));

        const shot = await cdp.send("Page.captureScreenshot", {
          format: "png",
          clip: { x: 0, y: 0, width: size.width, height: size.height, scale: 1 },
        });
        const outPath = path.join(outDir, `${s.name}.png`);
        fs.writeFileSync(outPath, Buffer.from(shot.data, "base64"));
        console.log(`Captured ${s.name}.png (${size.width}x${size.height} @${s.scale ?? 2}x)`);
      }
    },
    ["--hide-scrollbars"],
  );
}

captureAll().catch((err) => {
  console.error(err);
  process.exit(1);
});
