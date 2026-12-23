/** All the CSS of the morning page. System fonts only; nothing is loaded from outside. */
export const PAGE_STYLE = `
:root{--ink:#2a1710;--soft:#6d4a39;--sand:#f0cf9f;--card:#fbe9cb;--line:#dcb27c;--board:#15110f;--flap:#26201c;--cream:#f7ead0;--dim:#a8957d;--ok:#8edb8f;--late:#ffb638;--bad:#ff7355;--num:"Bahnschrift","DIN Alternate","Roboto Condensed","Arial Narrow",sans-serif}
*{box-sizing:border-box}body{margin:0;background:var(--sand);color:var(--ink);font:17px/1.55 "Segoe UI",system-ui,sans-serif;overflow-wrap:anywhere}
header{position:relative;background:linear-gradient(#5d9cc4,#a9c9cc 45%,#ffdca0 88%);padding:52px 24px 190px;overflow:hidden}
header svg{position:absolute;left:0;bottom:-1px;width:100%;height:210px}.in{max-width:1120px;margin:0 auto;position:relative}
.when{font:600 17px var(--num);letter-spacing:.02em;margin:0 0 10px}h1{font:700 clamp(34px,5.2vw,62px)/1.04 var(--num);letter-spacing:-.015em;margin:0;max-width:17em;text-wrap:balance}
main{max-width:1168px;margin:-150px auto 0;padding:0 24px 70px;position:relative}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.board{background:var(--board);color:var(--cream);border-radius:10px;padding:22px 26px 12px;box-shadow:0 0 0 7px #3b2c23,0 26px 50px rgba(70,28,8,.42)}
.bt{display:flex;justify-content:space-between;align-items:baseline;gap:12px;font:600 23px var(--num);color:var(--late);margin-bottom:12px}.bt h2{font:inherit;margin:0;letter-spacing:0}.bt span{color:var(--cream)}
table,thead,tbody{display:block;width:100%;border-collapse:collapse}th{font-weight:inherit;text-align:left}td,th{display:block;padding:0;min-width:0}
.row{display:grid;grid-template-columns:74px 236px 1fr 224px 252px;gap:18px;align-items:center;padding:12px 0;border-top:1px solid #372d27}.hd{color:var(--dim);font-size:14px;padding:5px 0;border:0}
.t,.pr{font:600 22px var(--num);font-variant-numeric:tabular-nums}.pr{display:flex;flex-wrap:wrap;gap:4px 9px;font-size:20px}.pr a{color:inherit;text-decoration-color:#77675a;text-underline-offset:4px}.what{line-height:1.35}.what small{display:block;color:var(--dim);font-size:14px}
.name{display:block;font:600 21px var(--num);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.f{display:flex;flex-wrap:wrap;gap:2px}.f i{font:600 23px/36px var(--num);font-style:normal;width:22px;height:36px;text-align:center;border-radius:3px;background:linear-gradient(var(--flap) 49%,#0b0908 49%,#0b0908 52%,#1f1a17 52%)}.f i.s{background:none;width:7px}
.ok i{color:var(--ok)}.late i{color:var(--late)}.bad i{color:var(--bad)}.wait i{color:var(--dim)}
@media (prefers-reduced-motion:no-preference){.f i{animation:fl .34s both;animation-delay:calc(var(--k)*26ms)}@keyframes fl{0%{transform:rotateX(90deg);filter:brightness(2)}60%{transform:rotateX(-18deg)}100%{transform:none}}}
.two{display:grid;grid-template-columns:1.12fr 1fr;gap:44px;margin-top:54px}.two>*{min-width:0}h2{font:700 31px/1.15 var(--num);letter-spacing:-.01em;margin:0 0 6px}h2+p{margin:0 0 18px;color:var(--soft)}
ol,ul{list-style:none;margin:0;padding:0}.d li{display:grid;grid-template-columns:66px 1fr;gap:14px;padding:12px 0;border-top:1px solid var(--line)}.d time{font:600 18px/1.45 var(--num);font-variant-numeric:tabular-nums}.d b{display:block;line-height:1.4}.d span{color:var(--soft);font-size:15.5px}.d .unsolved span{color:#a3241a}
.miss{background:var(--board);color:var(--cream);border-radius:10px;padding:26px 28px;margin-bottom:38px}.miss h2{color:var(--bad)}.miss h2+p{color:var(--cream)}pre{white-space:pre-wrap;font:15px/1.5 Consolas,ui-monospace,monospace;background:#26201c;border-left:0;border-radius:5px;padding:13px 15px;margin:0 0 14px}.miss p:last-child{margin:0;color:#d9c7ab}
.todo li,.not li{padding:11px 0;border-top:1px solid var(--line)}.todo{margin-bottom:38px}.todo b{display:block}.todo span,.not li{color:var(--soft)}
footer{margin-top:46px;color:var(--soft);font-size:15px}
@media(max-width:860px){.name{white-space:normal}header{padding:34px 18px 180px}main{padding:0 14px 50px}.board{padding:18px 16px 6px}.hd{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);padding:0}.row{grid-template-columns:auto 1fr;gap:9px 14px;padding:16px 0}.what,.st{grid-column:1/-1}.pr{grid-column:1/-1;font-size:18px}.f i{width:20px;height:33px;font-size:20px;line-height:33px}.bt{font-size:19px}.two{grid-template-columns:1fr;gap:38px;margin-top:40px}.miss{padding:20px 18px}}
`;
