# READMEの画面と出力例

[プロジェクトの概要](../../README.md)で使った例は架空のポンプ点検です。圧力計の表示や判断基準は画面の説明用です。

## 現行アプリの画面

生成画像と合成音声から作った短い動画を、撮影用のデータ領域に取り込みました。Fastモードで解析した後、文字起こしの「圧力形」を「圧力計」、「メモリ」を「目盛り」に直し、話者名を付けました。判断基準は2つの発言をもとに手作業でまとめました。

| 画像 | 撮影した状態 |
| --- | --- |
| [文字起こし](transcript.png) | 動画の7秒地点で、6秒から始まる発言を表示 |
| [知識レビュー](review.png) | 2つの発言と静止画を結び付け、承認する前の状態 |
| [資料出力](documents.png) | 承認した1件を公開用の作業手順書として出力する設定 |

[手順書の例](sample/report.md)は、この素材から出力したKnowledge Packageの `report.md` と参照先の画像です。どちらもそのまま収録しています。

## 画面デザイン案

[動画編集](concept-timeline.jpg)、[スクリーンショット撮影](concept-capture.jpg)、[Context抽出](concept-context.jpg)の縮小画像は、[画面一覧](../ui-concepts/index.html#all)で撮影しました。[各画面の生成プロンプト](../ui-concepts/prompts.md)も参照できます。

## サンプル動画の背景画像

組み込みの画像生成ツールで、[文字起こし画面のデザイン案](../ui-concepts/screens/transcript.png)を参照して作成しました。

~~~text
Use case: photorealistic-natural
Image 1 is the visual reference for a sample training clip in a Japanese documentation project. Create only the photograph in its left video panel, edge-to-edge in landscape 16:9. A close-up of a clean circular black-rimmed pressure gauge attached to a blue industrial water pump, white face and a clear green sector in the upper right. A single black needle points toward the green sector. A white knit gloved index finger enters from the right to indicate this green arc without obscuring the dial. Natural workshop light and gently defocused pipes. Keep photographic detail and natural textures. Retain simple analog dial markings and MPa. No software interface, no buttons, no other text, no watermark, no border.
~~~
