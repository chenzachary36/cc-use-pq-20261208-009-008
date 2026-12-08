export function screen(manifest,station) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>布面质检实训台</title>
<link rel="stylesheet" href="/studio.css">
</head>
<body data-worker="/${manifest.worker}" data-station="${station}">
<header>
<div><h1>布面质检实训台</h1><p id="roll-title">正在读取练习</p></div>
<nav aria-label="工作台"><a href="/">学生区</a><a href="/review">教师区</a></nav>
</header>
<main><p id="status" role="status">正在加载</p></main>
<script type="module" src="/${manifest.shell}"></script>
</body>
</html>`;
}
