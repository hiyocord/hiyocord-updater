# hiyocord-updater

Cloudflareに置いたhiyocordを、自動で更新します。次の2つのWorkerで動きます。

| | 役割 |
|---|---|
| updater | nexusと各サービスを更新する。nexusから依頼を受けて、サービスを追加する |
| updater loader | 最新のupdaterを配置する |

- GitHub Releasesで配布中の、新しい版だけを入れます。
- 動作を確認してから切り替え、動かなければ前の版に戻します(nexusとサービス)。
- どちらのWorkerも公開URLを持ちません。

## ドキュメント
- [仕組みと責務](docs/design.md)
- [手動でデプロイする](docs/deploy.md)
- [開発に参加する](CONTRIBUTING.md)

## ライセンス
[MIT](LICENSE)
