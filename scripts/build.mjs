import esbuild from 'esbuild';

const watch = process.argv.includes('--watch');

const sharedConfig = {
  entryPoints: ['src/extension.ts'],
  outfile: 'dist/extension.js',
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  mainFields: ['module', 'main'],
  external: ['vscode'],
  sourcemap: true,
  logLevel: 'info'
};

if (watch) {
  const context = await esbuild.context(sharedConfig);
  await context.watch();
  console.log('Watching extension bundle...');
} else {
  await esbuild.build(sharedConfig);
}
