import katexCss from 'katex/dist/katex.min.css?raw';

const fontUrls = import.meta.glob('/node_modules/katex/dist/fonts/*.woff2', {
  eager: true,
  query: '?url',
  import: 'default',
});

export { fontUrls, katexCss };
