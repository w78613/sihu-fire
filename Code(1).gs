/**
 * 四湖分隊小幫手機器人 — 後台程式（Google Apps Script）
 * 功能：同仁綁定編號、填假接力私訊下一個人、逾時12小時第一次提醒（之後每24小時一次）、
 *       自動檢查每月200則額度（150/180則提醒分隊長）、調假結果通知、
 *       調假申請FCM推播給分隊長、調假核准/退回FCM推播給申請人與另一方
 *       （瀏覽器沒開也會跳通知，不用LINE；LINE私訊仍由班表APP另行呼叫）。
 *
 * 部署前在「專案設定 → 指令碼屬性」填入：
 *   LINE_TOKEN   = Channel access token (long-lived)
 *   SHARED_KEY   = 自訂一串密碼（班表APP呼叫後台時驗證，之後填進APP設定）
 *   FIREBASE_URL = https://sihu-fire-duty-default-rtdb.asia-southeast1.firebasedatabase.app
 *   LEADER_ID    = 分隊長人員編號（預設 1）
 *   FCM_SERVICE_ACCOUNT_JSON = Firebase服務帳戶私密金鑰JSON整份內容
 *     （Firebase主控台 → 專案設定 → 服務帳戶 → 產生新的私密金鑰下載，
 *       只貼在這裡，不要上傳GitHub、不要傳聊天室）
 *   FCM_PROJECT_ID = Firebase專案ID（預設 sihu-fire-duty）
 * 部署：部署 → 新增部署作業 → 網頁應用程式 → 執行身分「我」、存取權「所有人」
 * Webhook 網址 = 部署網址 + ?key=SHARED_KEY的值
 * 逾時提醒：部署後在編輯器執行一次 setupTriggers() 建立每小時檢查的觸發器
 * 版本：2026-12-24 新增調假結果推播 notifyPersonPush（核准/退回通知雙方；
 *       貼回後須重新部署新版本才生效）
 */

var P = PropertiesService.getScriptProperties();
var LINE_TOKEN = P.getProperty('LINE_TOKEN');
var SHARED_KEY = P.getProperty('SHARED_KEY');
var FIREBASE_URL = (P.getProperty('FIREBASE_URL') || '').replace(/\/$/, '');
var LEADER_ID = P.getProperty('LEADER_ID') || '1';
var APP_URL = 'https://w78613.github.io/sihu-fire/';
var FCM_SERVICE_ACCOUNT_JSON = P.getProperty('FCM_SERVICE_ACCOUNT_JSON');
var FCM_PROJECT_ID = P.getProperty('FCM_PROJECT_ID') || 'sihu-fire-duty';

/* ---------- 入口 ---------- */
function doPost(e) {
  var key = e && e.parameter && e.parameter.key;
  var body = {};
  try { body = JSON.parse(e.postData.contents || '{}'); } catch (err) {}

  // LINE Webhook（綁定編號）
  if (body.events) {
    body.events.forEach(handleLineEvent);
    return json({ ok: true });
  }
  // 班表APP呼叫
  if (!SHARED_KEY || key !== SHARED_KEY) return json({ ok: false, error: 'key錯誤' });
  try {
    if (body.action === 'notifyNext') return json(notifyNext(body));
    if (body.action === 'notifyPerson') return json(notifyPerson(body.personId, body.text));
    if (body.action === 'notifySwapPush') return json(notifySwapPush(body));
    if (body.action === 'notifyPersonPush') return json(notifyPersonPush(body));
    if (body.action === 'quota') return json({ ok: true, quota: quotaInfo() });
    if (body.action === 'bindings') return json({ ok: true, bindings: fbGet('lineBot/bindings') || {} });
    return json({ ok: false, error: '未知action' });
  } catch (err) {
    return json({ ok: false, error: String(err) });
  }
}
function doGet(e) {
  if (!SHARED_KEY || !e.parameter || e.parameter.key !== SHARED_KEY) return json({ ok: false });
  return json({ ok: true, quota: quotaInfo(), bindings: fbGet('lineBot/bindings') || {} });
}
function json(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

/* ---------- LINE 事件：綁定 ---------- */
function handleLineEvent(ev) {
  if (ev.type !== 'message' || !ev.message || ev.message.type !== 'text') return;
  var userId = ev.source && ev.source.userId;
  var text = String(ev.message.text || '').trim();
  var m = text.match(/^(\d{1,2})$/);
  if (m && userId) {
    var pid = String(parseInt(m[1], 10));
    var staff = fbGet('duty_system/global/staffData') || [];
    var person = null;
    for (var i = 0; i < staff.length; i++) if (String(staff[i].id) === pid) person = staff[i];
    fbPut('lineBot/bindings/' + pid, userId);
    reply(ev.replyToken, '已綁定 ' + pid + '號' + (person ? person.name : '') +
      '，之後輪到你填假會私訊通知你。');
  } else if (ev.replyToken) {
    reply(ev.replyToken, '請傳你的編號完成綁定，例如傳「4」。');
  }
}

/* ---------- 接力通知 ---------- */
function notifyNext(body) {
  // body: { month:'2027-02', cls:'A'|'B', fromId, nextId, nextName }
  var now = Date.now();
  fbPut('lineBot/relay/' + body.month + '/' + body.cls, {
    currentId: body.nextId, since: now, lastRemind: now, done: false
  });
  var text = '輪到你填' + monthLabel(body.month) + '假了，填完記得按「我填完了，通知下一個人」。\n' + APP_URL;
  var r = notifyPerson(body.nextId, text);
  checkQuotaWarn();
  return r;
}
function notifyPerson(personId, text) {
  var bindings = fbGet('lineBot/bindings') || {};
  var userId = bindings[String(personId)];
  if (!userId) return { ok: false, error: '未綁定', personId: personId };
  var q = quotaInfo();
  if (q && q.remaining <= 0) return { ok: false, error: '本月額度已用完', quota: q };
  var res = linePush(userId, text);
  return { ok: res, quota: quotaInfo() };
}
function monthLabel(ym) {
  var p = String(ym).split('-');
  return (parseInt(p[0], 10) - 1911) + '年' + parseInt(p[1], 10) + '月';
}

/* ---------- FCM推播（調假申請給分隊長／調假結果給雙方） ---------- */
function notifySwapPush(body) {
  // body: { fromId, fromName, toId, toName, date:'2026-12-25', returnDate:'' }
  if (!body || !body.date || !/^\d{4}-\d{2}-\d{2}$/.test(body.date))
    return { ok: false, error: '調假通知資料不完整' };
  var clean = function (s) {
    return String(s || '').replace(/[\r\n]/g, ' ').slice(0, 20);
  };
  var text = '申請人：' + body.fromId + '號' + clean(body.fromName) +
    (body.toName ? ' ⇄ ' + body.toId + '號' + clean(body.toName) : '') +
    '\n調假日期：' + swapDateLabel(body.date) +
    (body.returnDate ? '\n還假日期：' + swapDateLabel(body.returnDate) : '') +
    '\n請到班表APP核准';
  return sendPush('push/tokens/leader', '🔔 新的調假申請待核准', text,
    'sihu-swap-push', '分隊長尚未開啟推播通知');
}
/* 調假核准/退回推播給指定同仁（申請人與另一方各呼叫一次）。
   token由班表APP在同仁按「開啟調假通知」時存入 push/tokens/person/編號；
   分隊長（1號）若只有舊的 push/tokens/leader 也會推播到。 */
function notifyPersonPush(body) {
  // body: { personId, title, body, tag }
  var pid = parseInt(body && body.personId, 10);
  if (!pid || !body.title || !body.body)
    return { ok: false, error: '推播通知資料不完整' };
  var title = String(body.title).replace(/[\r\n]/g, ' ').slice(0, 40);
  var text = String(body.body).slice(0, 300);
  var tag = String(body.tag || 'sihu-swap-result').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60);
  var r = sendPush('push/tokens/person/' + pid, title, text, tag,
    '對方尚未開啟推播通知');
  if (!r.ok && r.error === '對方尚未開啟推播通知' && String(pid) === String(LEADER_ID))
    r = sendPush('push/tokens/leader', title, text, tag, '對方尚未開啟推播通知');
  return r;
}
/* 推播到某路徑下所有裝置token；失效token（404）自動刪除 */
function sendPush(tokensPath, title, text, tag, noTokenError) {
  var tokensObj = fbGet(tokensPath) || {};
  var deviceIds = Object.keys(tokensObj).filter(function (k) {
    return tokensObj[k] && tokensObj[k].token;
  });
  if (!deviceIds.length) return { ok: false, error: noTokenError };
  if (!FCM_SERVICE_ACCOUNT_JSON)
    return { ok: false, error: '後台未設定FCM服務帳戶金鑰' };
  var accessToken;
  try {
    accessToken = fcmAccessToken();
  } catch (err) {
    return { ok: false, error: 'FCM推播失敗', detail: String(err) };
  }
  var sent = 0, failed = 0;
  deviceIds.forEach(function (deviceId) {
    var res = UrlFetchApp.fetch(
      'https://fcm.googleapis.com/v1/projects/' + FCM_PROJECT_ID + '/messages:send', {
        method: 'post', contentType: 'application/json',
        headers: { Authorization: 'Bearer ' + accessToken },
        payload: JSON.stringify({
          message: {
            token: tokensObj[deviceId].token,
            notification: { title: title, body: text },
            data: { type: 'swap', url: APP_URL + '#swap', tag: tag },
            webpush: {
              notification: {
                icon: APP_URL + 'icon-192.png',
                badge: APP_URL + 'icon-192.png',
                tag: tag, renotify: true,
                requireInteraction: true, vibrate: [200, 100, 200]
              },
              fcm_options: { link: APP_URL + '#swap' }
            }
          }
        }),
        muteHttpExceptions: true
      });
    var code = res.getResponseCode();
    if (code === 200) {
      sent++;
    } else {
      failed++;
      // token已失效（解除安裝/換裝置）就刪掉，避免一直推播失敗
      if (code === 404) fbDelete(tokensPath + '/' + deviceId);
    }
  });
  if (!sent) return { ok: false, error: 'FCM推播失敗', sent: sent, failed: failed };
  return { ok: true, sent: sent, failed: failed };
}
function swapDateLabel(iso) {
  var p = String(iso).split('-').map(Number);
  var wd = '日一二三四五六'[new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay()];
  return (p[0] - 1911) + '年' + p[1] + '月' + p[2] + '日（週' + wd + '）';
}
function b64url_(input) {
  return Utilities.base64EncodeWebSafe(input).replace(/=+$/, '');
}
/* 用服務帳戶JWT換OAuth2 access token（FCM HTTP v1用） */
function fcmAccessToken() {
  var sa = JSON.parse(FCM_SERVICE_ACCOUNT_JSON);
  var now = Math.floor(Date.now() / 1000);
  var unsigned = b64url_(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' +
    b64url_(JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now, exp: now + 3600
    }));
  var signature = Utilities.computeRsaSha256Signature(unsigned, sa.private_key);
  var jwt = unsigned + '.' + b64url_(signature);
  var res = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
    method: 'post',
    payload: {
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt
    },
    muteHttpExceptions: true
  });
  var data = JSON.parse(res.getContentText() || '{}');
  if (!data.access_token)
    throw new Error('FCM授權失敗（' + res.getResponseCode() + '），請檢查服務帳戶金鑰');
  return data.access_token;
}

/* ---------- 逾時提醒（每小時觸發器） ---------- */
function setupTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('checkOverdue').timeBased().everyHours(1).create();
}
function checkOverdue() {
  var relay = fbGet('lineBot/relay') || {};
  var now = Date.now(), H = 3600 * 1000;
  Object.keys(relay).forEach(function (month) {
    Object.keys(relay[month] || {}).forEach(function (cls) {
      var s = relay[month][cls];
      if (!s || s.done || !s.currentId || !s.since) return;
      // 輪到後12小時未填第一次提醒，之後每24小時再提醒，直到填完/跳過（接力推進會重置since）
      // lastRemind == since 表示這一步尚未提醒過（APP推進接力時兩者同時寫入）
      var remindedBefore = s.lastRemind && s.lastRemind > s.since;
      var due = remindedBefore
        ? (now - s.lastRemind >= 24 * H)
        : (now - s.since >= 12 * H);
      if (due) {
        var waitedHrs = Math.floor((now - s.since) / H);
        notifyPerson(s.currentId,
          '提醒：輪到你填' + monthLabel(month) + '假已經超過' + waitedHrs + '小時，填完記得按「我填完了，通知下一個人」。\n' + APP_URL);
        s.lastRemind = now;
        fbPut('lineBot/relay/' + month + '/' + cls, s);
      }
    });
  });
  checkQuotaWarn();
}

/* ---------- 額度檢查 ---------- */
function quotaInfo() {
  try {
    var limit = lineGet('https://api.line.me/v2/bot/message/quota');
    var used = lineGet('https://api.line.me/v2/bot/message/quota/consumption');
    var total = limit.type === 'limited' ? limit.value : 200;
    return { total: total, used: used.totalUsage || 0, remaining: total - (used.totalUsage || 0) };
  } catch (err) { return null; }
}
function checkQuotaWarn() {
  var q = quotaInfo();
  if (!q) return;
  var ym = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM');
  [150, 180].forEach(function (mark) {
    if (q.used >= mark) {
      var flagPath = 'lineBot/quotaWarn/' + ym + '/' + mark;
      if (!fbGet(flagPath)) {
        fbPut(flagPath, true);
        var bindings = fbGet('lineBot/bindings') || {};
        if (bindings[LEADER_ID]) linePush(bindings[LEADER_ID],
          'LINE機器人本月已用 ' + q.used + '/' + q.total + ' 則，剩 ' + q.remaining + ' 則。');
      }
    }
  });
}

/* ---------- LINE API ---------- */
function linePush(userId, text) {
  var res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', {
    method: 'post', contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + LINE_TOKEN },
    payload: JSON.stringify({ to: userId, messages: [{ type: 'text', text: text }] }),
    muteHttpExceptions: true
  });
  return res.getResponseCode() === 200;
}
function reply(replyToken, text) {
  UrlFetchApp.fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'post', contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + LINE_TOKEN },
    payload: JSON.stringify({ replyToken: replyToken, messages: [{ type: 'text', text: text }] }),
    muteHttpExceptions: true
  });
}
function lineGet(url) {
  var res = UrlFetchApp.fetch(url, {
    headers: { Authorization: 'Bearer ' + LINE_TOKEN }, muteHttpExceptions: true
  });
  return JSON.parse(res.getContentText() || '{}');
}

/* ---------- Firebase ---------- */
function fbGet(path) {
  var res = UrlFetchApp.fetch(FIREBASE_URL + '/' + path + '.json', { muteHttpExceptions: true });
  try { return JSON.parse(res.getContentText()); } catch (err) { return null; }
}
function fbDelete(path) {
  UrlFetchApp.fetch(FIREBASE_URL + '/' + path + '.json', {
    method: 'delete', muteHttpExceptions: true
  });
}
function fbPut(path, value) {
  UrlFetchApp.fetch(FIREBASE_URL + '/' + path + '.json', {
    method: 'put', contentType: 'application/json',
    payload: JSON.stringify(value), muteHttpExceptions: true
  });
}
