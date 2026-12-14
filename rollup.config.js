// rollup.config.js
import { nodeResolve } from '@rollup/plugin-node-resolve';
import {default as html, makeHtmlAttributes} from '@rollup/plugin-html';
import terser from '@rollup/plugin-terser';
import {readFileSync, writeFileSync} from 'node:fs';


// stolen from https://github.com/rollup/plugins/blob/master/packages/html/src/index.ts
const template = ({attributes, files, meta, publicPath, title }) => { 

  // console.log({attributes}, files);
  const scripts = (files.js || [])
    .map(({ fileName, code }) => {
      const attrs = makeHtmlAttributes(attributes.script);
      // inline the script. no external scripts
      return `<script ${attrs}>
${code}
</script>`;
    })
    .join('\n');

  const links = (files.css || [])
    .map(({ fileName }) => {
      const attrs = makeHtmlAttributes(attributes.link);
      return `<link href="${publicPath}${fileName}" rel="stylesheet"${attrs}>`;
    })
    .join('\n');

  const metas = meta
    .map((input) => {
      const attrs = makeHtmlAttributes(input);
      return `<meta${attrs}>`;
    })
    .join('\n');

  return `
<!doctype html>
<html lang=en class=state--landing>
  <head>
    <meta charset="utf-8">
    <title>${title}</title>
    ${metas}
    <link rel="icon" href="data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 100 100%22><text y=%22.9em%22 font-size=%2290%22>☕</text></svg>">
    <style>
      ${readFileSync('./src/style.css', 'utf-8')}
    </style>
    ${links}
  </head>
  <body>
   ${readFileSync('./src/body.html', 'utf-8')}
   ${scripts}
  </body>
</html>`;

 }

 const createNoUploadTemplate = (bodyPath, faviconEmoji, extraCssPaths = []) => ({attributes, files, title}) => {
  const scripts = (files.js || [])
    .map(({code}) => {
      const attrs = makeHtmlAttributes(attributes.script);
      // inline the script. no external scripts
      return `<script ${attrs}>
${code}
</script>`;
    })
    .join('\n');

  const extraCss = extraCssPaths.map(p => readFileSync(p, 'utf-8')).join('\n');

  return `
<!doctype html>
<html lang=en class="state--landing" no-upload>
  <head>
    <meta charset="utf-8">
    <title>${title}</title>
    <link rel="icon" href="data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 100 100%22><text y=%22.9em%22 font-size=%2290%22>${faviconEmoji}</text></svg>">
    <style>
      ${extraCss}
      ${readFileSync('./src/style.css', 'utf-8')}
    </style>
  </head>
  <body>
   ${readFileSync(bodyPath, 'utf-8')}
   ${scripts}
  </body>
</html>`;
 };

const inlineMicrolighterJsGrammar = {
  name: 'inline-microlighter-js-grammar',
  transform(code, id) {
    if (!id.endsWith('microlighter/dist/grammar-dependencies.js')) return null;
    return {
      code:
        `import __jsGrammar from './grammars/javascript.js';\n` +
        code.replace(
          'import(`./grammars/${language}.js`)',
          'Promise.resolve({default: language === "javascript" ? __jsGrammar : null})',
        ),
      map: {mappings: ''},
    };
  },
};

const plugins = [
  inlineMicrolighterJsGrammar,
  nodeResolve({browser: true}),
  {
    // For bundlebuddy
    generateBundle(options) {
      const deps = [];
      for (const id of this.getModuleIds()) {
        const m = this.getModuleInfo(id);
        if (m != null && !m.isExternal) {
          for (const target of m.importedIds) {
            deps.push({ source: m.id, target })
          }
        }
      }
      if (!options.file) return;
      const graphFile = options.file.replace(/\.js$/, '.graph.json');
      writeFileSync(graphFile, JSON.stringify(deps, null, 2));
    },
  }
];



export default [{
  input: 'src/app.js',
  output: {
    file: 'dist/app.js',
    format: 'es',
    sourcemap: true,
  },
  plugins: [
    ...plugins,
    // With this, we dont minify when building via watch.
    !process.env.INWATCHBUILD &&
      terser({
        ecma: 2021,
        output: {
          comments: (node, comment) => {
            const text = comment.value;
            if (text.includes('The Lighthouse Authors') && comment.line > 1) return false;
            return /@ts-nocheck - Prevent tsc|@preserve|@license|@cc_on|^!/i.test(text);
          },
          max_line_len: 1000,
        },
      }),
    html({
      template,
      title: 'trace.cafe'
    }),
  ],
}, {
  input: 'src/fieldtrace.js',
  output: {
    file: 'dist/fieldtrace.js',
    format: 'es',
    sourcemap: true,
  },
  external: ['./fieldtrace-convert.js'],
  plugins: [
    ...plugins,
    html({
      template: createNoUploadTemplate('./src/fieldtrace.html', '🌱'),
      fileName: 'fieldtrace.html',
      title: 'fieldtrace | trace.cafe',
    }),
  ],
}, {
  input: 'src/no-upload.js',
  output: {
    file: 'dist/no-upload.js',
    format: 'es',
    sourcemap: true,
  },
  external: ['./fieldtrace-convert.js'],
  plugins: [
    ...plugins,
    html({
      template: createNoUploadTemplate('./src/no-upload.html', '☕', ['./node_modules/microlighter/dist/themes/github.css']),
      fileName: 'no-upload.html',
      title: 'no upload | trace.cafe',
    }),
  ],
}];
