# Eumenes Interact

Brave の検証に Eumenes と同じ配布版 `eumenes-interact@0.1.3-eumenes.2` を使用します。
`eumenes/vendor/interact` にある MIT ライセンスの配布物を変更せずに同梱しています。ライセンスはアーカイブ内の `package/LICENSE` にあります。

利用箇所は `adapters/mcp/session`（標準入出力による通信）と `adapters/playwright-mcp/response`（応答の解析）です。
応答形式は `@playwright/mcp@0.0.83` に対応します。更新時には両者の組み合わせを検証してください。

SHA-256 は `a88153a824ecb0ecc01e152dd52e19842d3880754d7da3a3f6103e572f769d2c` です。
