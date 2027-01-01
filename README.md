# hiyocord-updater

hiyocordを利用者のCloudflareに配置し、自動で更新します。

|  | 役割 |
| --- | --- |
| [installer](packages/installer/README.md) | 画面から入力された値で、nexus、updater、updater loaderを配置する |
| updater | nexusと各サービスを更新する。nexusから依頼を受けて、サービスを追加する |
| updater loader | 最新のupdaterを配置する |

- GitHub Releasesで配布中の、新しい版だけを入れます。
- 動作を確認してから切り替え、動かなければ前の版に戻します(nexusとサービス)。
- updaterとupdater loaderは、公開URLを持ちません。

## ドキュメント

- [仕組みと責務](docs/design.md)
- [手動でデプロイする](docs/deploy.md)
- [開発に参加する](CONTRIBUTING.md)

## ライセンス

[MIT](LICENSE)。ロゴは含みません。ビルドのときに取得するロゴは、[hiyocord/brand-assets](https://github.com/hiyocord/brand-assets)のライセンスに従います。
