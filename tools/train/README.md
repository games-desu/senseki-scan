# ラリー解析の係数（`tools/rally-model.json`）を作り直す手順

開発用。このフォルダは配布物に入れない（配布するのは `tools/rally-model.js` と `tools/rally-model.json` だけ）。
必要なもの: Node・ffmpeg・Python 3 と numpy。

**ffmpeg はアプリと同じ `ffmpeg-static` を `SENSEKI_FFMPEG` で指定する。** 指定しないと CapCut 同梱の ffmpeg が使われ、同じ録画でも元の解析の結果が変わるので、前の結果と比べられない（2026-12-27 に dblT の 3 点で確認）。

## 何を学習しているか

`tools/rally-model.js` が、ポイントごとの解析結果（`p<i>.json`）・録画の音・打点まわりの色の票から、打点・側・球種を決め直す。

| 係数 | 中身 | 使うところ |
|---|---|---|
| `audio.hit` / `audio.cls` | 小さなネットワーク（隠れ 1 層） | 打球音らしさ・音だけの球種 |
| `a.hit` / `a.side` / `a.cls` | 決定木の束 | 音が使える録画の、打点か・どちらの側か・球種 |
| `v.*` | 同上（音の手がかりを使わない） | 音の無い録画・打球音が見つからない録画 |
| `a.dp` / `v.dp` | 並びを選ぶときの重み 4 つ | 自分と相手が交互になる並びを選ぶ |

`dp.bias` は打を採る基準の甘さ。小さくすると余分が減り、見逃しが増える。音を使う版（`a`）は 1.5、使わない版（`v`）は 2（`train.py` の `DP`）。2026-12-28 に正解を足したら余分が増えたので、`a` だけ 2 → 1.5 にした。`v` は 1.5 にすると通しが 76.6 → 73.9% に下がるので変えていない。数字は `docs/rally-analysis.md` の「2026-12-28」の節。

手がかりの計算は、学習でも本番でも `tools/rally-model.js` の同じ関数を使う。**`hitFeats`・`clsFeats`・`votes`・`MelStream` を変えたら、必ず学習し直す**（列の意味がずれる）。

## 正解と録画

`sets.json` に、録画・正解（`samples/rally/gt-*.json`）・決め直す前の解析結果の置き場所を書く。`samples/` は git に入れていない（Drive の `01_アプリ開発\senseki-capture\samples`）。

- `kind: eval` は評価専用。学習にも調整にも使わない。
- `w` は学習での重み（[打点・側, 球種]）。書かないとシングルス [1,1]・ダブルス [3,2]（ダブルスの正解が少なかったための底上げ）。2026-12-27 の録画のダブルスは 250 点あって底上げが要らないので [1,1]。[3,2] のままだとシングルスの余分が 56 → 62 に増えた。
- 1 本の録画をシングルスとダブルスに分けた組（`1228s` と `dbl1228`）は `video` が同じなので、採点のときにまとめて抜かれる。
- `lag` は音声の遅れ（コマ・10ms）。`rally-model.js` の `audioLag` で出した値を書く。
- `fever` は保存済みのフィーバーのバナー（`fever-banners.json`）。`export.js run` が、アプリと同じく仕上げの後に反映する。書いておかないと、フィーバーの打が実際より低く出る。
- 決め直す前の解析結果は `samples/rally/ident/base/<dir>/p<idx>.json`。`RALLYMODEL=0` を付けて `rally-match.js` を走らせたものを置く。

## 手順（`W` は作業フォルダ。リポジトリの外に作る）

```
node   tools/train/export.js mel   W
node   tools/train/export.js votes W
python tools/train/train.py  audio W
node   tools/train/export.js hit   W a
node   tools/train/export.js hit   W v
python tools/train/train.py  hit   W a
python tools/train/train.py  hit   W v
node   tools/train/export.js cls   W a gt
node   tools/train/export.js cls   W v gt
python tools/train/train.py  cls   W a
python tools/train/train.py  cls   W v
node   tools/train/export.js run   W a 名前     録画を 1 本ずつ抜いた係数で最後まで動かす（採点用）
python tools/train/score.py  base 名前          正解と比べる（--conf で球種の取り違え、--eval で評価専用の録画）
python tools/train/train.py  final W            全部の録画で学習し tools/rally-model.json を書く
```

- `train.py audio` は、ダブルスの録画の音も教材に入れる（既定 `--dbl 1`）。入れないときと比べて、見逃しも余分も無いポイントがシングルスで 90 → 102（139 点中）に増えた。ダブルスは 15（23 点中）のまま。
- 時間の目安（24 スレッドのPC・374 点を足した後・2026-12-28）: 音 8 分、`export.js hit` a 10 秒・v 2 分、`train.py hit` 2〜3 分、`train.py cls` 約 4 分（a と v を同時に）、`run` 30 秒〜2 分、`final` 2 分強。
- 引数: `-j N`（同時に動かす数）、`--rec a,b`（採点する録画だけに絞る）、`--skip a,b`（学習に使わない録画）、`--w '{"dbl1228":[1,1]}'`（録画の重み。[打点・側, 球種]）、`--align <json>`（前に合わせた時刻を使い回す）、`final --out <json>`（**付けないと `tools/rally-model.json` を上書きする**）。
- `train.py cls --seq` は、正解の並びに加えて「自分で推定した並び」も教材に混ぜる。試したが差が無かったので使っていない。

## 係数の差し替え

- `RALLYMODEL=<係数.json>` … その係数で動かす。録画を抜いて学習した係数（`W/fold/<録画>.json`）を、`rally-match.js` やアプリの流れのまま試すときに使う。
  - この使い方では、音のずれを合わせるために音なし版（`v`）の係数も要る。`train.py cls W v` まで済んでいない `fold` には入っていないので、そのときは今の `tools/rally-model.json` の `v` を足す（ずれを合わせるところにしか使わない）。
- `RALLYMODEL=0` … 仕上げを掛けない（今までの解析結果のまま）。

## 守ること

- **`kind: eval` の録画は、設定を固めた後に 1 回だけ採点する。** そこを見て調整しない。2026-12-25 に 1 回使った。
- **効果は「その録画を抜いて学習した係数」（`run`）で測る。** `final` の係数を学習に使った録画で採点すると、実力より良く出る。
- 新しい録画の正解を足すときは、下書きに `rally-model.json` の結果を使ってよいが、時刻・側・球種を録画で見て直す。
  - 2026-12-27 の録画（374 点）では、先に 44 点を採点用に取り分けて正解を固定し、公開版の係数で採点してから、残り 330 点を学習に足した。330 点の下書きは公開版の結果で、確からしさ 0.9 以上の打はそのまま採り（採点用の 44 点では 262 打中 257 打が正しかった）、0.9 未満・間が空いた所・同じ側が続く所・サーブの順に合わない所を録画で見て直した。
  - 2026-12-26 の録画は学習に入れていないので、これからも答え合わせに使える。2026-12-27 の採点用 44 点は学習に入れていないが、同じ試合の別の点が入っているので、足した後の係数では実力より良く出る。
- 学習に使った録画はすべて FHD 60fps。それ以外の録画には仕上げを掛けない（`rally-match.js` の `useModel`）。
