# JavaScript / decode-only

`vadg-decode.min.js` 是零依赖 IIFE，暴露全局对象 `VADG`（仅解码/绘制/导出）：

```html
<canvas id="view"></canvas>
<script src="./vadg-decode.min.js"></script>
<script>VADG.render('#view', './image.vadg');</script>
```

主要 API：`decodeVadg` / `decodeVadgFile` / `decodeVadgToImageData` / `drawVadgToCanvas` / `vadgToPngBlob` / `render` / `renderAll`。
