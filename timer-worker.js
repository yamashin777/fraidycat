/*
 * timer-worker.js — 画面の裏にあるタブでも遅れないタイマー（app.jsのwakeAfter参照）
 * Chromeは裏のタブのsetTimeoutを1分に1回まで遅らせるが、Worker内のタイマーは対象外。
 * {id, ms} を受け取り、ms ミリ秒後に id を返すだけ。
 */
onmessage = e => { const {id, ms} = e.data; setTimeout(() => postMessage(id), ms); };
