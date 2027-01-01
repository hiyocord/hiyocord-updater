# hiyocord-updater

hiyocordを利用者のCloudflareアカウントにデプロイし、自動で更新します。

|  | 役割 |
| --- | --- |
| [installer](packages/installer/README.md) | 画面で入力された値を使い、nexus、updater、updater loaderをデプロイする。アンインストールもできる |
| updater | nexusと各サービスを更新する。nexusから依頼を受けて、サービスを追加する |
| updater loader | 最新のupdaterをデプロイする |

- GitHub Releasesで配布中のバージョンのうち、現在より新しいものにだけ更新します。
- nexusとサービスは、新しいバージョンの動作を確認してから切り替えます。問題があれば前のバージョンに戻します。
- updaterとupdater loaderは、公開URLを持ちません。

## ドキュメント

- [仕組みと責務](docs/design.md)
- [手動でデプロイする](docs/deploy.md)
- [開発に参加する](CONTRIBUTING.md)

## ライセンス

[MIT](LICENSE)。ロゴは含みません。ビルド時に取得するロゴは、[hiyocord/brand-assets](https://github.com/hiyocord/brand-assets)のライセンスに従います。
