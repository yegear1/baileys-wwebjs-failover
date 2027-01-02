function parseArgs(argv) {
  let mode = "main";
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--mode" && argv[i + 1]) {
      mode = argv[i + 1];
      i += 1;
    }
  }
  if (mode !== "main" && mode !== "dedup") {
    throw new Error(`Invalid --mode "${mode}": expected "main" or "dedup"`);
  }
  return { mode };
}

const { mode } = parseArgs(process.argv.slice(2));
const target = mode === "main" ? "../dist/main.js" : "../dist/utils/dedup.js";
await import(target);

const rssMb = process.memoryUsage().rss / (1024 * 1024);
process.stdout.write(`METRIC:rss_mb=${rssMb.toFixed(2)}\n`);
