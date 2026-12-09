# JavaScript / encode-decode

`vadg-all.min.js` 是零依赖 IIFE，同时暴露 `VADG`（解码）与 `VADGEncoder`（编码）两个全局对象：

```html
<canvas id="view"></canvas>
<script src="./vadg-all.min.js"></script>
<script>
  const bytes = await VADGEncoder.imageToVadg(file);
  VADGEncoder.downloadVadg(bytes, 'image.vadg');
  VADG.render('#view', bytes);
</script>
```

与分别引入 `vadg-decode.min.js` + `vadg-encode.min.js` 完全等价，但只需一个文件。
