# hiyocord-updater

hiyocordを利用者のCloudflareにデプロイし、自動で更新します。

|  | 役割 |
| --- | --- |
| [installer](packages/installer/README.md) | 画面から入力された値で、nexus、updater、updater loaderをデプロイする |
| updater | nexusと各サービスを更新する。nexusから依頼を受けて、サービスを追加する |
| updater loader | 最新のupdaterをデプロイする |

- GitHub Releasesで配布中の、新しいバージョンにだけ更新します。
- 動作を確認してから切り替え、動かなければ前のバージョンに戻します(nexusとサービス)。
- updaterとupdater loaderは、公開URLを持ちません。

## ドキュメント

- [仕組みと責務](docs/design.md)
- [手動でデプロイする](docs/deploy.md)
- [開発に参加する](CONTRIBUTING.md)

## ライセンス

[MIT](LICENSE)。ロゴは含みません。ビルドのときに取得するロゴは、[hiyocord/brand-assets](https://github.com/hiyocord/brand-assets)のライセンスに従います。
