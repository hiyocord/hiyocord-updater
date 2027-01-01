# hiyocord-updater

## 0.8.3

### Patch Changes

- [#4](https://github.com/hiyocord/hiyocord-updater/pull/4) [`4ba8ea4`](https://github.com/hiyocord/hiyocord-updater/commit/4ba8ea49baac9f50a9a83850150d2c52ba3ffb87) Thanks [@kurages](https://github.com/kurages)! - サービスの追加で、同じ名前のKVが既にある場合に失敗する不具合を修正する

## 0.8.2

### Patch Changes

- [#24](https://github.com/hiyocord/hiyocord-updater/pull/24) [`d6e77c1`](https://github.com/hiyocord/hiyocord-updater/commit/d6e77c171b32046d47b5d4e0846c92132cb511b2) Thanks [@kurages](https://github.com/kurages)! - 静的ファイルに `_headers` か `_redirects` を含む成果物を、デプロイできるようにする
- Updated dependencies [[`d6e77c1`](https://github.com/hiyocord/hiyocord-updater/commit/d6e77c171b32046d47b5d4e0846c92132cb511b2)]:
  - hiyocord-shared@0.1.2
  - hiyocord-updater-loader@0.1.2

## 0.8.1

### Patch Changes

- [#22](https://github.com/hiyocord/hiyocord-updater/pull/22) [`22ed117`](https://github.com/hiyocord/hiyocord-updater/commit/22ed11772210b37e96a340bef082fdf46052ad0c) Thanks [@kurages](https://github.com/kurages)! - サービス追加の依頼に含まれるバージョンを固定して導入するようにした。nexusが画面に表示したバージョンと実際に導入するバージョンを一致させ、同意した権限と実体のずれを防ぐ。バージョンが省略された場合は従来どおり最新を導入する。更新は引き続き最新を解決するため、権限が増えなければ新しいバージョンが自動で反映される。
- Updated dependencies [[`22ed117`](https://github.com/hiyocord/hiyocord-updater/commit/22ed11772210b37e96a340bef082fdf46052ad0c)]:
  - hiyocord-shared@0.1.1
  - hiyocord-updater-loader@0.1.1

## 0.8.0

### Minor Changes

- [#20](https://github.com/hiyocord/hiyocord-updater/pull/20) [`5dceef2`](https://github.com/hiyocord/hiyocord-updater/commit/5dceef205cd5268402d600074251e9dd1af39762) Thanks [@kurages](https://github.com/kurages)! - サービスを追加するときと、追加した後に、独自ドメインを割り当てられるようにする

## 0.7.0

### Minor Changes

- [#18](https://github.com/hiyocord/hiyocord-updater/pull/18) [`a686c73`](https://github.com/hiyocord/hiyocord-updater/commit/a686c732dde90f806b512d89be697a0f7e6c9c0c) Thanks [@kurages](https://github.com/kurages)! - サービスの入力値を、追加した後もnexusの画面から設定できるようにする。更新で必須の入力が増えた場合は、入力されるまで更新を保留する

## 0.6.0

### Minor Changes

- [#14](https://github.com/hiyocord/hiyocord-updater/pull/14) [`ebd16a7`](https://github.com/hiyocord/hiyocord-updater/commit/ebd16a7fec9003cf57574c1673eeb42b047474f0) Thanks [@kurages](https://github.com/kurages)! - サービスが鍵やトークンなどの値を自分で作り、Secretとして保存できるようにする

## 0.5.0

### Minor Changes

- [#13](https://github.com/hiyocord/hiyocord-updater/pull/13) [`4ee69ed`](https://github.com/hiyocord/hiyocord-updater/commit/4ee69ed0c5880373171c202e681b3500867ceb82) Thanks [@kurages](https://github.com/kurages)! - nexusの画面から、定期実行を待たずにサービスを更新できるようにする。サービスごとに更新の履歴を残し、サービスのバージョンをnexusに登録する

## 0.4.0

### Minor Changes

- [#11](https://github.com/hiyocord/hiyocord-updater/pull/11) [`8d2fe52`](https://github.com/hiyocord/hiyocord-updater/commit/8d2fe529ee28c220e6a22229acd7a6d5b60895f6) Thanks [@kurages](https://github.com/kurages)! - サービスの権限が増える更新を、利用者が同意するまで保留する

## 0.3.1

### Patch Changes

- [#9](https://github.com/hiyocord/hiyocord-updater/pull/9) [`b032a32`](https://github.com/hiyocord/hiyocord-updater/commit/b032a326d6fa6fc57e8e9720a462c252a8972392) Thanks [@kurages](https://github.com/kurages)! - nexusに後から独自ドメインを付けた場合にも、更新とサービスの追加ができるようにする

## 0.3.0

### Minor Changes

- [#7](https://github.com/hiyocord/hiyocord-updater/pull/7) [`4a174d5`](https://github.com/hiyocord/hiyocord-updater/commit/4a174d5f6b77ed8453afd6d0471caaaa81dab11b) Thanks [@kurages](https://github.com/kurages)! - サービスで、D1、Queue、R2、Workflow、Durable Object、定期実行を使えるようにする。更新でリソースが増えた場合も、自動で作成する

## 0.2.0

### Minor Changes

- [#5](https://github.com/hiyocord/hiyocord-updater/pull/5) [`ecc8d21`](https://github.com/hiyocord/hiyocord-updater/commit/ecc8d215f052141bdcd32746f9983f65080eb2a2) Thanks [@kurages](https://github.com/kurages)! - サービスを、利用者の承認なしでnexusに登録する
