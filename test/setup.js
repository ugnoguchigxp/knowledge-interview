import { setDefaultTimeout } from 'bun:test';

// FFmpegやChromiumを使うテストと準備処理は、Bun既定の5秒を超える。
setDefaultTimeout(60_000);
