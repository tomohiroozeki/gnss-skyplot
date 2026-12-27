# GNSS Skyplot data sources and notices

配信するデータとコードの出典です。Sources and notices for this distribution.

- 放送暦 / Broadcast ephemerides: BKG GNSS Data Center, BCEP08BKG0, an IGS RTS broadcast ephemeris product. Public RINEX 3.05 navigation records from BKG were converted to schema-2 JSON containing selected orbit and broadcast Health fields. Initial snapshot NAV generation: 2026-12-27T18:01:44+09:00; acquisition: 2026-12-27T18:15:42+09:00. Each snapshot records both times in its generation and fetched fields. Thanks to BKG, the IGS, and contributing organizations. [BKG public archive](https://igs.bkg.bund.de/root_ftp/NTRIP/BRDC/), [IGS RTS product list](https://www.igs.org/rts/products).
- 衛星メタデータはInternational GNSS Service（IGS）Satellite Metadata SINEX。DLR発行、ヘッダーの生成元期 `26:345:52596`、形式SINEX 2.02。表示に必要なPRN・SVN、適用期間、衛星識別情報を抽出した。IGS、およびデータ提供者・スポンサー・協力機関に謝意を表する。引用は Johnston, G., Riddell, A., and Hausler, G. (2017), “The International GNSS Service,” *Springer Handbook of Global Navigation Satellite Systems*, pp. 967–982。[IGS公式引用](https://igs.org/about-2/#citation)、[元SINEX](https://files.igs.org/pub/station/general/igs_satellite_metadata.snx)
- IGSはデータ・製品の品質、信頼性、可用性、特定目的への適合性を保証していない。生命に関わる用途には使用しない。[IGSデータ・製品の利用条件と免責](https://igs.org/wp-content/uploads/2020/09/IGS-Data-and-Product-Disclaimer-and-Terms-of-Use-200805.pdf)
- NGA EGM96 15分格子。OSGeo PROJのGTX配布版、Public Domain。[配布元](https://github.com/OSGeo/proj-datumgrid#worldwide-egm96-geoid-model)
- 世界地図は “Made with Natural Earth”。公式v5.1.2の1:50m land GeoJSONを使用する。[配布版](https://github.com/nvkelso/natural-earth-vector/tree/v5.1.2/geojson)、[Natural Earth利用条件](https://www.naturalearthdata.com/about/terms-of-use/)
- オプション地図の出典表記は「国土地理院（地理院タイル）」とする。[地理院タイル一覧](https://maps.gsi.go.jp/development/ichiran.html)
- 軌道計算の参照はRTKLIB b34。Copyright (c) 2007-2020, T. Takasu。BSD 2-Clauseの条件・保証否認は `LICENSE-RTKLIB-b34.txt` に収録。
