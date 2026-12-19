import assert from "node:assert";
import { parseArticle } from "../src/index.js";

// --- parseArticle on a representative article page ---
{
  const html = `<!doctype html><html><head>
    <title>Hello World</title>
    <meta property="og:title" content="OG Hello">
    <meta name="author" content="Jane Doe">
    <meta name="article:published_time" content="2025-01-02T03:04:05Z">
    <meta property="og:image" content="/img/hero.jpg">
    <meta name="description" content="A test post">
  </head><body>
    <nav><a href="/">Home</a></nav>
    <article>
      <h1>The Title</h1>
      <p>First paragraph of the body content goes here.</p>
      <p>Second paragraph with <strong>bold</strong> and <a href="https://x.example">a link</a>.</p>
      <ul><li>one</li><li>two</li></ul>
      <pre><code class="language-js">const x = 1;</code></pre>
    </article>
  </body></html>`;
  const a = parseArticle(html, "https://example.com/post");
  assert.strictEqual(a.title, "OG Hello", "title should prefer og:title");
  assert.strictEqual(a.author, "Jane Doe", "author from meta");
  assert.strictEqual(a.published_at, "2025-01-02T03:04:05Z", "date from meta");
  assert.strictEqual(a.image, "https://example.com/img/hero.jpg", "image absolute");
  assert.ok(a.markdown.includes("First paragraph"), "body present");
  assert.ok(a.markdown.includes("**bold**"), "bold rendered");
  assert.ok(a.markdown.includes("[a link](https://x.example)"), "link rendered");
  assert.ok(a.markdown.includes("```js"), "code fence + language");
  assert.ok(a.word_count > 5, "word count sane");
  console.log("parseArticle OK  word_count=" + a.word_count);
}

// --- SSRF guard is exported through validateTarget? not exported; test via parser only here.
// The SSRF host block is verified live through the gateway in the run.

console.log("All unit checks passed.");
