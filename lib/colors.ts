// ─── 桜・お守り・やわらか リブランド (2026-05-14) ──────────────────
// 全ページで統一して使用
export const C = {
  // ─── 背景 ───
  bg: '#FFF9FA',         // 桜白
  bgPale: '#FFFAFC',     // 淡桜白
  bgLight: '#FFF8FA',    // 桜薄
  // ─── テキスト ───
  dark: '#3D2D38',       // テキストは継承 (読みやすさ優先)
  dark2: '#6B5060',      // サブテキスト
  // ─── ピンク系 ───
  pink: '#E8879A',       // 桜ピンク (やや明度上げ)
  pinkLight: '#F4B0BF',  // 桜淡
  pinkDeep: '#D45060',   // 濃い桜 (= danger と同色)
  pinkMuted: '#B0909A',  // くすみ
  pinkBg: '#FFE8EE',     // ピンク背景
  pinkHover: '#ED93B1',  // ホバー時ボーダー
  // ─── 縁取り・タグ ───
  border: '#F0DDE2',     // 桜縁取り (少し赤み)
  tagBg: '#FCF1F4',      // 桜タグ
  tagBg2: '#FBEAF0',     // 桜タグ（濃いめ）
  tagText: '#9A8890',    // タグテキスト
  // ─── ニュートラル ───
  white: '#FFFFFF',
  // 白い用紙で読みやすく、色の塗りを使わない印刷/PDF用。
  printInk: '#222',
  printMuted: '#555',
  printRule: '#bbb',
  // ⭐️の承認済みA4横並び明細。通常画面・既存の白黒印刷には適用しない。
  goalPrintInk: '#354047',
  goalPrintMuted: '#6c747d',
  goalPrintSoft: '#7b828a',
  goalPrintRule: '#dce1e5',
  goalPrintHeaderRule: '#bbc3ca',
  goalPrintMemoRule: '#c8cfd5',
  goalPrintSales: '#3f5c71',
  goalPrintVisits: '#426e65',
  goalPrintRemaining: '#966a79',
  goalPrintAchieved: '#4d7b69',
  goalPrintDateInk: '#557087',
  goalPrintDateFill: '#f5f8fa',
  goalPrintDateBorder: '#d6e0e8',
  goalPrintElapsedInk: '#8c713b',
  goalPrintElapsedFill: '#fcfaf3',
  goalPrintElapsedBorder: '#e9dfc8',
  goalPrintLocalInk: '#8c5d6c',
  goalPrintLocalFill: '#f8f1f4',
  goalPrintRemoteInk: '#57738b',
  goalPrintRemoteFill: '#f0f5f9',
  goalPrintLocalBanaiInk: '#8b713f',
  goalPrintLocalBanaiFill: '#faf6ed',
  goalPrintRemoteBanaiInk: '#79688b',
  goalPrintRemoteBanaiFill: '#f5f1f8',
  goalPrintOtherFill: '#f3f4f5',
  miniBg: '#F9F6F7',     // ミニ指標セル背景
  rankBadge: '#F5F0F2',  // 通常ランクバッジ
  // ─── 状態色 ───
  danger: '#D45060',     // エラー
  dangerLight: '#E87080',
  dangerBg: '#FFE8EC',
  dangerBorder: '#FFC0CB',
  // ─── アクセント ───
  chartBlue: '#759DCD',  // 県外の指名実績グラフ
  chartBlueBg: '#EDF4FB',
  chartBlueText: '#355F87',
  // ⭐️目標リスト: 承認済みモックの中立色と落ち着いたアクセント。
  goalText: '#332D31',
  goalMuted: '#70666C',
  goalBorder: '#E9E2E6',
  goalBg: '#FAF8F8',
  goalAccent: '#A94464',
  goalBand: '#F2EDF0',
  vipRoomInk: '#5B3489',
  vipRoomBg: '#EDE2FA',
  vipRoomWash: '#F8F3FD',
  // ⭐️会議モード: 承認済みPC表。金額は会議専用の独立した記録。
  meetingNavy: '#0D2D52',
  meetingBlueBand: '#E5EDF8',
  meetingPurple: '#75548F',
  meetingPurpleBg: '#F3EFFA',
  meetingPurpleBand: '#EAE1F5',
  meetingInk: '#263950',
  meetingMuted: '#68788D',
  meetingRule: '#DCE4EF',
  meetingMoneyBg: '#F0F8F5',
  meetingHonBg: '#F0F3FD',
  meetingBanBg: '#FFF1F5',
  meetingAfterBg: '#FFF9E9',
  meetingSoft: '#F8FAFC',
  chartPurple: '#B995CB', // 場内の指名実績グラフ
  gold: '#C0A050',       // ゴールド (基準カード等)
  goldBg: '#FAF5E8',
  goldText: '#8C6F3A',
  beige: '#B89968',      // 教科書「行動編」タブ
  beigeLight: '#D4B58A',
  beigeBg: '#FAF2E4',
  // ─── ヘッダー ───
  headerBg: 'linear-gradient(160deg, #FFF1F4 0%, #FFFFFF 100%)',
  headerText: '#3D2D38',
  // ─── 状態色 (v0.3.50-B 追加) ───
  //   「良い/注意/警戒」を示す情報色。淡ピンク階調に埋もれないためのトークン。
  //   無印 = 淡背景上のテキスト/枠線用、*Bg = 淡背景、*Deep = 塗りつぶし背景 (白文字前提)
  success: '#3D8B5F',      // 良い状態 (経過日数30日以内 等)
  successBg: '#E4F5EC',
  successDeep: '#0F6E56',  // トースト成功の塗り背景
  warning: '#C9A53A',      // 軽い注意 (31-60日 等)
  warningBg: '#FCF4D9',
  warningDeep: '#B47B12',  // トースト警告の塗り背景
  caution: '#D67A2C',      // 強い注意 (61-90日 等)
  cautionBg: '#FCE7D3',
  dangerDeep: '#B3322B',   // トーストエラーの塗り背景
  // ─── タグ・チップ強調 (v0.3.50-B 追加) ───
  tagTextStrong: '#72243E', // 濃ピンクチップ (tagBg2) 上の強調テキスト
}

// ログインページ用（やさしいダークモード）
export const CLogin = {
  bg: '#3D2838',         // やわらかいダーク
  dark: '#2A1A26',
  panel: '#4E3548',
  pink: '#F2839B',
  pinkLight: '#F9B0C1',
  pinkMuted: '#D4A0AE',
  border: 'rgba(242, 131, 155, 0.3)',
  text: '#FFF5F7',
  textMuted: '#D4A0AE',
  danger: '#E06070',
}
