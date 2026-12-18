//2026/12/18  23:25  v3.2 (QX): 窗口感知调度 / 任务缓存 / 签到日历+补签 / 广告任务(AdToken+EcpmToken) / 失败分类 + 日志缓冲 + 广告诊断
//2026/12/18  23:40  v1.0: 广告专用（只做 Type 1003/8003 广告任务：取 token → 上报 → 领奖）
//2026/12/18  23:59  更新: 模板捕获过滤 content-type / fetchJSON 头大小写去重 / HTTP 错误带 body 前 180 字
//2026/12/19  00:19  更新: 捕获 tmead cookie（含 qz_gdt）存入模板，取广告时 mergeCookie 合并
//2026/12/19  00:27  更新: 捕获弹窗（凭证/广告模板获取通知，qz_gdt 只报有无，各 60 秒节流）
//2026/12/19  00:31  真机 qz_gdt：无（请求头 cookie 里没有）→ 改查 body.cookie 并合并，弹窗分报 header/body
//2026/12/19  00:37  模板按广告位分存，取广告优先同广告位模板；弹窗报捕获广告位号
//2026/12/19  00:41  弹窗非即时（60 秒节流致错位）→ 改内容变化才弹，弹窗带捕获时刻
//2026/12/19  00:47  真机 302004 任务广告位 qz_gdt header/body 均无 → 加响应 cookie 诊断
//2026/12/19  00:54  真机 95 项全空填充；响应 cookie 是不透明令牌非键值对 → 诊断脱敏；加同广告位跳过/单轮3广告位/全空冷却30分钟
//2026/12/19  01:01  原生能播广告 → 脚本请求差异；模板深拷贝不污染存档，同广告位 A/B 原样重放 vs 现逻辑
//2026/12/19  01:06  A/B 均空填充 → 差异不在 body；广告请求改 opts.policy=direct 直连测试出口
//2026/12/19  01:15  直连亦空、捕获头无签名类字段 → 加模板结构诊断（字段名+长度）查 one-time 字段
//2026/12/19  01:25  模板含 ad_user_info 加密串+cid/seq，疑签名绑 seq/time → 加纯原样档一字段不改
//2026/12/19  01:37  纯原样 302004 取牌成功x11 定案签名绑 seq/time；收尾只留纯原样+无同广告位模板跳过，上报错误带 msg
//2026/12/19  02:23  302114 取牌成功奖励66，上报 100024 参数校验不通过-1 → 加原生上报字段诊断
/*
@Name：QQ音乐 广告任务专用
@说明：只跑广告任务（看视频得金币 / 翻倍 / 翻卡 / 限时下载等 1003/8003 类型），
       复用主脚本的签名、凭证、广告模板、缓存与日志；不动签到/抽奖/普通任务。

[rewrite_local]
^https:\/\/u6\.y\.qq\.com\/cgi-bin\/musics\.fcg\?.*_webcgikey=(?:GetSignInSummary|TaskActDataReport|GetSignInCalendar).* url script-request-body https://raw.githubusercontent.com/a802522/qqmusic-ads/main/qqmusic_ads.js
^https:\/\/tmead\.y\.qq\.com\/maproxy\/getInfo url script-request-body https://raw.githubusercontent.com/a802522/qqmusic-ads/main/qqmusic_ads.js

[task_local]
0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56,57,58,59 * * * * https://raw.githubusercontent.com/a802522/qqmusic-ads/main/qqmusic_ads.js, tag=QQ音乐广告任务, enabled=true

[MITM]
hostname = u6.y.qq.com, tmead.y.qq.com

@逻辑：
- 查询全量任务，过滤出 adConfig() 可识别的 Type 1003/8003 任务（含 GetTaskDoubleTasks 翻倍链）
- 每个任务：getAdToken（tmead 实时广告）→ runVideo 上报（AdToken 或 EcpmToken+RewardGold）→ 领奖
- 单任务最多 8 次/轮；单轮最多 40 次上报；空填充立即换下一个任务；运行锁防重叠（配合每分钟 cron）
- 有成功才弹通知；当天首次全空填充会弹一条「无广告填充」诊断
*/
const QK = "qqmusic_qx_data";
const QLOG = "qqmusic_qx_logs";
const QV = "qqmusic_qx_video_queue";
const QA = "qqmusic_qx_ad_template";
const AD = "https://tmead.y.qq.com/maproxy/getInfo";
const MINI = "https://u.y.qq.com/cgi-bin/musicu.fcg";
const APP = "https://u6.y.qq.com/cgi-bin/musics.fcg";
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) MicroMessenger/8.0 miniProgram";

function read(key, fallback) {
    try {
        const value = $prefs.valueForKey(key);
        return value ? JSON.parse(value) : fallback;
    } catch (e) {
        return fallback;
    }
}

function write(key, value) {
    return $prefs.setValueForKey(JSON.stringify(value), key);
}

let __logBuf = null;
function qlog(stage, message) {
    const time = new Date().toLocaleString("zh-CN", { hour12: false });
    const line = time + " [" + stage + "] " + message;
    console.log("[QQMusic] " + line);
    if (!__logBuf) { try { __logBuf = read(QLOG, []) || []; } catch (e) { __logBuf = []; } }
    __logBuf.push(line);
    if (__logBuf.length > 200) __logBuf = __logBuf.slice(-200);
}
function flushLogs() {
    if (!__logBuf) return;
    try { write(QLOG, __logBuf.slice(-200)); } catch (e) {}
    __logBuf = null;
}

function cookieStringMap(text) {
    const map = {};
    String(text || "").split(";").forEach(function (p) {
        const i = p.indexOf("=");
        if (i > 0) map[p.slice(0, i).trim()] = p.slice(i + 1).trim();
    });
    return map;
}

function mergeCookie(base, extra) {
    const map = cookieStringMap(base);
    const ex = extra || {};
    for (const k of Object.keys(ex)) {
        if (ex[k] && !(k in map)) map[k] = ex[k];
    }
    return Object.keys(map).map(function (k) { return k + "=" + map[k]; }).join("; ");
}

function cookieMap(headers) {
    const result = {};
    const names = Object.keys(headers || {});
    for (const name of names) {
        if (name.toLowerCase() !== "cookie") continue;
        const parts = String(headers[name] || "").replace(/cookie\s*:\s*/gi, "").split(";");
        for (const part of parts) {
            const index = part.indexOf("=");
            if (index > 0) result[part.slice(0, index).trim()] = part.slice(index + 1).trim();
        }
    }
    return result;
}

function requestParts(body) {
    try {
        const data = JSON.parse(body || "{}");
        return Object.keys(data).filter(k => /^req_?\d+$/.test(k)).map(k => data[k]).filter(Boolean);
    } catch (e) {
        return [];
    }
}

async function capture() {
    const cookie = cookieMap($request.headers);
    const parts = requestParts($request.body);
    const authst = cookie.qm_keyst || cookie.qqmusic_key || "";
    const uin = String(cookie.uin || cookie.wxuin || "").replace(/^o/, "");
    const old = read(QK, {});
    if (authst && uin) {
        const summary = parts.find(x => x.method === "GetSignInSummary");
        const taskList = parts.find(x => x.method === "GetSignInTaskList");
        const data = Object.assign({}, old, {
            uin,
            authst,
            refresh_key: cookie.refresh_key || old.refresh_key || "",
            login_type: cookie.tmeLoginType || old.login_type || "1",
            cookie: Object.keys(cookie).length ? Object.keys(cookie).map(k => k + "=" + cookie[k]).join("; ") : old.cookie || "",
            act_id: summary && summary.param && summary.param.ActID || old.act_id || "Z25hHGi",
            scene_id: taskList && taskList.param && taskList.param.ScenesID || old.scene_id || "2",
            updated_at: Date.now()
        });
        const changed = old.authst !== data.authst || old.refresh_key !== data.refresh_key;
        const credKey = data.refresh_key ? "完整" : "缺refresh_key";
        const notifyCred = old.capture_notify_key !== credKey;
        data.capture_notify_key = credKey;
        write(QK, data);
        qlog("凭证", changed ? "登录材料已更新" : "登录材料已校验");
        qlog("凭证", data.refresh_key ? "自动续期材料完整" : "缺少 refresh_key");
        if (notifyCred) $notify("QQ音乐广告", "凭证已获取", new Date().toTimeString().slice(0, 8) + " 捕获，" + (data.refresh_key ? "自动续期材料完整" : "缺少 refresh_key，约 3 天后需重新打开签到页"));
    }
    if ($request.url.indexOf("tmead.y.qq.com/maproxy/getInfo") !== -1) {
        try {
            const template = JSON.parse($request.body || "{}");
            if (template.msg_ad_req_info && template.msg_phone_info) {
                const headers = {};
                for (const key of Object.keys($request.headers || {})) {
                    if (!/^(host|content-length|accept-encoding|cookie|content-type)$/i.test(key)) headers[key] = $request.headers[key];
                }
                // qz_gdt（广点通广告 cookie）真机实测不在请求头 cookie 里 → body.cookie 一并查、一并存
                const headerCookie = cookieMap($request.headers);
                const bodyCookie = cookieStringMap(typeof template.cookie === "string" ? template.cookie : "");
                const adCookie = Object.assign({}, bodyCookie, headerCookie);
                const oldTemplate = read(QA, null) || {};
                const channel = String(template.msg_ad_req_info.ad_channel_id || "");
                const tplKey = channel + "|" + (headerCookie.qz_gdt ? 1 : 0) + "|" + (bodyCookie.qz_gdt ? 1 : 0);
                const notifyTpl = oldTemplate.notify_key !== tplKey;
                const templates = oldTemplate.templates || {};
                templates[channel] = { body: template, headers, cookie: adCookie, saved_at: Date.now() };
                write(QA, { body: template, headers, cookie: adCookie, templates, saved_at: Date.now(), notify_key: tplKey });
                const gdtWhere = new Date().toTimeString().slice(0, 8) + " 捕获，广告位 " + (channel || "未知") + "，qz_gdt header：" + (headerCookie.qz_gdt ? "有" : "无") + " body：" + (bodyCookie.qz_gdt ? "有" : "无");
                qlog("广告", "请求模板已保存，" + gdtWhere);
                qlog("广告", "cookie 键名 header[" + Object.keys(headerCookie).join(",") + "] body[" + Object.keys(bodyCookie).join(",") + "]");
                const qk = read(QK, null);
                if (qk && qk.ad_cooldown_until) { delete qk.ad_cooldown_until; write(QK, qk); }   // 新捕获解除空填充冷却，立即复测
                if (notifyTpl) $notify("QQ音乐广告", "广告模板已获取", gdtWhere);
            }
        } catch (e) {}
    }
    const video = parts.find(x => x.module === "music.activeCenter.ActTaskNewSvr" && x.method === "TaskActDataReport" && x.param && x.param.actDataExt && (x.param.actDataExt.AdToken || x.param.actDataExt.EcpmToken));
    if (video) {
        const queue = read(QV, []);
        const item = {
            module: video.module,
            method: video.method,
            param: video.param,
            captured_at: Date.now()
        };
        const ext = video.param.actDataExt || {};
        qlog("原生上报", "param字段[" + Object.keys(video.param).join(",") + "] actData=" + video.param.actData + " fromID=" + video.param.fromID + " taskID=" + video.param.taskID);
        qlog("原生上报", "actDataExt " + Object.keys(ext).map(function (k) { const v = ext[k]; return k + ":" + typeof v + (typeof v === "string" ? v.length : "=" + v); }).join(","));
        const encoded = JSON.stringify(item.param);
        if (!queue.some(x => JSON.stringify(x.param) === encoded)) {
            queue.push(item);
            write(QV, queue.slice(-30));
            console.log("[QQMusic] 已缓存一个视频完成回调");
        }
    }
}

function errText(error) {
    let value = error;
    if (error && error.error) value = error.error;
    else if (error && error.message) value = error.message;
    if (typeof value === "string") return value.slice(0, 600);
    try {
        return JSON.stringify(value, (key, item) => /cookie|token|authst|musickey|refresh|openid|uin|sign/i.test(key) ? "<hidden>" : item).slice(0, 600);
    } catch (e) {
        return Object.prototype.toString.call(value);
    }
}

function fetchJSON(url, body, cookie, extraHeaders) {
    const headers = {
        "Content-Type": url === AD ? "application/json;charset=UTF-8" : "application/x-www-form-urlencoded",
        "User-Agent": url === AD ? "QQ%E9%9F%B3%E4%B9%90/21261 CFNetwork/3896.200.61 Darwin/27.2.0" : UA,
        "Accept": "application/json"
    };
    if (extraHeaders) {
        for (const key of Object.keys(extraHeaders)) {
            if (/^(host|content-length|accept-encoding|cookie|content-type)$/i.test(key)) continue;
            // 大小写不敏感去重：避免 Content-Type/content-type 并存被网关判成重复头
            for (const exist of Object.keys(headers)) {
                if (exist.toLowerCase() === key.toLowerCase()) delete headers[exist];
            }
            headers[key] = extraHeaders[key];
        }
    }
    if (cookie) {
        for (const exist of Object.keys(headers)) if (exist.toLowerCase() === "cookie") delete headers[exist];
        headers.Cookie = cookie;
    }
    return $task.fetch({
        url,
        method: "POST",
        headers,
        body: typeof body === "string" ? body : JSON.stringify(body),
        opts: url === AD ? { hints: false, redirection: true, policy: "direct" } : { hints: false, redirection: true }
    }).then(response => {
        if (!response || response.statusCode < 200 || response.statusCode >= 300) throw new Error("HTTP " + (response && response.statusCode || "未知") + ((response && response.body) ? " " + String(response.body).slice(0, 180).replace(/\s+/g, " ") : ""));
        try {
            return JSON.parse(response.body);
        } catch (e) {
            throw new Error("接口返回非 JSON");
        }
    }, error => {
        throw new Error(errText(error));
    });
}

// 抓包实测：10 位 uin 在 comm 里是 JSON number，19 位 uin 是 JSON string。
// 直接 Number("1152921504866857815") 会丢精度 → 必须超过 15 位时保留字符串。
function uinValue(uin) {
    const s = String(uin == null ? "" : uin).replace(/^o/, "");
    return s.length > 15 ? s : Number(s);
}

function appComm(data, ct, cv, mesh, extra) {
    const comm = {
        g_tk: hash33(data.authst),
        uin: uinValue(data.uin),
        format: "json",
        inCharset: "utf-8",
        outCharset: "utf-8",
        notice: 0,
        platform: "h5",
        needNewCode: 1,
        ct: ct === undefined ? 23 : ct,
        cv: cv === undefined ? 0 : cv,
        mesh_devops: mesh || "DevopsBase"
    };
    if (extra) {
        for (const key of Object.keys(extra)) if (extra[key] !== undefined) comm[key] = extra[key];
    }
    return comm;
}

function appPost(data, method, requests, options) {
    const list = Array.isArray(requests) ? requests : [requests];
    const opts = options || {};
    const payload = { comm: appComm(data, opts.ct, opts.cv, opts.mesh, opts.extraComm) };
    list.forEach((req, index) => payload["req_" + index] = req);
    const body = JSON.stringify(payload);
    const base = APP + "?_webcgikey=" + encodeURIComponent(method) + "&_=" + Date.now();
    const cookie = "uin=o" + data.uin + "; qm_keyst=" + data.authst;
    // 实测：sign 只校验中段 26 位；sign 缺省时服务端不校验。签名算法若日后失效（code 2000），
    // 去掉 sign 重试即可通行业务层（业务规则仍由服务端判定，不绕过任何价格/限额）。
    return fetchJSON(base + "&sign=" + zzcSign(body), body, cookie).then(response => {
        if (response && Number(response.code) === 2000) {
            qlog("签名", "sign 被拒(2000)，改用无 sign 重试");
            return fetchJSON(base, body, cookie);
        }
        return response;
    });
}

function syncSession(data) {
    if (data.cookie) data.cookie = data.cookie.replace(/(qm_keyst|qqmusic_key|p_lskey)=([^;]*)/g, "$1=" + data.authst);
    const template = read(QA, null);
    if (template && template.body) {
        if (typeof template.body.cookie === "string") template.body.cookie = template.body.cookie.replace(/(qm_keyst|qqmusic_key|p_lskey)=([^;]*)/g, "$1=" + data.authst);
        write(QA, template);
    }
}

async function refreshKey(data) {
    if (!data.refresh_key) return { ok: false, message: "缺少 refresh_key" };
    qlog("续期", "开始刷新 musickey");
    const response = await fetchJSON(MINI, {
        comm: {
            ct: 24,
            cv: 0,
            format: "json",
            tmeAppID: "qqmusic",
            tmeLoginType: data.login_type || "1",
            uin: uinValue(data.uin),
            authst: data.authst
        },
        req1: {
            module: "music.login.LoginServer",
            method: "Login",
            param: {
                str_musicid: data.uin,
                musicid: uinValue(data.uin),
                musickey: data.authst,
                refresh_key: data.refresh_key,
                loginMode: 2
            }
        }
    });
    const req = response.req1 || response.req_0;
    const result = req && req.data;
    if (response.code === 0 && req && req.code === 0 && result && result.musickey) {
        data.authst = result.musickey;
        if (result.refresh_key) data.refresh_key = result.refresh_key;
        data.updated_at = Date.now();
        syncSession(data);
        write(QK, data);
        const days = Math.round(Number(result.keyExpiresIn || 0) / 86400);
        qlog("续期", "成功，约 " + days + " 天有效");
        return { ok: true, days };
    }
    const message = "续期被拒绝 code=" + (req && req.code !== undefined ? req.code : response.code);
    qlog("续期", message);
    return { ok: false, message };
}

function excludedTask(task) {
    const text = (task.Name || "") + " " + (task.TaskActTypID || "");
    return /红包雨|集卡|RedPacket/i.test(text);
}

function taskDone(task) {
    return Number(task.State) === 3 || Number(task.TaskMaxTimes || 0) > 0 && Number(task.TaskFinishTime || 0) >= Number(task.TaskMaxTimes);
}

function collectTasks(value, actID, output) {
    if (Array.isArray(value)) {
        for (const item of value) collectTasks(item, actID, output);
        return;
    }
    if (!value || typeof value !== "object") {
        if (typeof value === "string" && value.charAt(0) === "{") {
            try { collectTasks(JSON.parse(value), actID, output); } catch (e) {}
        }
        return;
    }
    const currentAct = value.ActID || value.actID || actID;
    if (value.ID && value.Type !== undefined && value.State !== undefined && Array.isArray(value.PrizeList)) output.push(Object.assign({}, value, { _actID: currentAct || "Z1NRf2o" }));
    for (const key of Object.keys(value)) collectTasks(value[key], currentAct, output);
}

function uniqueTaskList(tasks) {
    const seen = {};
    return tasks.filter(task => {
        const key = task._actID + ":" + task.ID;
        if (!task.ID || seen[key]) return false;
        seen[key] = true;
        return true;
    });
}

async function queryTasks(data) {
    const tasks = [];
    // 2026-12-18：补全楼层（101/160/223/98/189/99/100）—— 原先只查 8 个楼层，会漏 28 项任务
    // （如 floor 101 的「开启播放页领金币提醒」Type1004，TaskActDataReport 直接可领 +100）
    for (const floorID of [161, 71, 193, 123, 144, 104, 347, 77, 101, 160, 223, 98, 189, 99, 100]) {
        const response = await appPost(data, "GetFloors", {
            module: "music.activeCenter.FloorManagerSvr",
            method: "GetFloors",
            param: { Release: 1, PageID: "18NtBy", PersonalityMode: 1, FloorIDs: [floorID] }
        }, { ct: 1, cv: 200305, mesh: "DevopsCoinCenter3" });
        if (response.req_0 && response.req_0.code === 0) collectTasks(response.req_0.data, "Z1NRf2o", tasks);
    }
    const moduleQueries = [
        ["Z1NRf2o", "ZGp4ja"],
        ["1nsAQf", "Z1jtHy7"],
        ["BwSXf", "Z2nBCLV"],
        ["VdPm8", "Z2nBCLV"]
    ];
    for (const query of moduleQueries) {
        const response = await appPost(data, "GetTaskModules", {
            module: "music.activeCenter.ActTaskNewSvr",
            method: "GetTaskModules",
            param: { actID: query[0], taskModuleIDs: [query[1]] }
        });
        if (response.req_0 && response.req_0.code === 0) collectTasks(response.req_0.data, query[0], tasks);
    }
    for (const method of ["EatMainPage", "SleepMainPage"]) {
        const response = await appPost(data, method, { module: "music.actCenter.CoinsActiveSvr", method, param: { PageID: "" } });
        if (response.req_0 && response.req_0.code === 0) collectTasks(response.req_0.data, "GHs5y", tasks);
    }
    const initial = uniqueTaskList(tasks);
    // GetTaskDoubleTasks 返回的是翻倍任务配置（日内稳定）→ 按天缓存，避免每 5 分钟重复 90 次请求
    const dkey = new Date().toDateString();
    data.doubleCache = data.doubleCache || {};
    let doubleCached = 0, doubleFetched = 0;
    for (const task of initial) {
        if (!adConfig(task) || taskDone(task)) continue;
        const ckey = dkey + ":" + task._actID + ":" + task.ID;
        let doubled = data.doubleCache[ckey];
        if (!doubled) {
            const response = await appPost(data, "GetTaskDoubleTasks", {
                module: "music.activeCenter.ActTaskNewSvr",
                method: "GetTaskDoubleTasks",
                param: { actID: task._actID, taskIDs: [task.ID] }
            });
            if (response.req_0 && response.req_0.code === 0) {
                doubled = response.req_0.data;
                data.doubleCache[ckey] = doubled;
                doubleFetched++;
            }
        } else {
            doubleCached++;
        }
        if (doubled) collectTasks(doubled, task._actID, tasks);
    }
    const result = uniqueTaskList(tasks);
    qlog("任务", "查询到 " + result.length + " 项任务");
    return result;
}

function adConfig(task) {
    try {
        const ext = JSON.parse(task.Ext && task.Ext.ActExt || "{}");
        let pos = ext.adPos && ext.adPos.ios;
        if (pos && typeof pos === "object") pos = pos.dynamicAdId || pos.id;
        if (!pos) return null;
        return { channel: String(pos).slice(0, 6), source: ext.source_id, ecpm: String(task.Ext && task.Ext.Ecpm || "") === "1" };
    } catch (e) {
        return null;
    }
}

async function getAdToken(data, config) {
    const saved = read(QA, null);
    if (!saved || !saved.body) throw new Error("缺少广告模板，请先打开一次视频任务页");
    // 优先用同广告位捕获的模板；没有才退回最近一次捕获的通用模板（准确性打折，日志会标明）
    const perChannel = saved.templates && saved.templates[config.channel];
    if (!perChannel) throw new Error("无同广告位模板，跳过广告位 " + config.channel);
    const tpl = perChannel;
    const defaultSources = { "302004": 10010, "302017": 4001101, "302035": 10010, "302055": 3001101 };
    const source = config.source || defaultSources[config.channel] || null;
    // A/B：同广告位先原样重放捕获请求（只刷新 time/seq），空填充再走现逻辑，定位请求差异
    const variants = ["纯原样"];   // 签名绑 seq/time，改任何字段都空填充（2026-12-19 真机定案）
    let lastDetail = "";
    for (const variant of variants) {
        const body = JSON.parse(JSON.stringify(tpl.body));
        if (variant !== "纯原样") {
            body.last_pull_time = body.time || Date.now();
            body.time = Date.now();
            body.seq = Array.from({ length: 32 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
        }
        let adCookie;
        if (variant !== "现逻辑") {
            adCookie = mergeCookie("", tpl.cookie || {});
        } else {
            if (!body.user_info) body.user_info = {};
            body.user_info.id = String(data.uin);
            body.msg_ad_req_info.ad_channel_id = Number(config.channel);
            body.msg_ad_req_info.custom_param = JSON.stringify({ pkg_name_resources: "", source_id: source, ad_purchase_info: "" });
            if (tpl.resp_cookie) body.cookie = tpl.resp_cookie;
            adCookie = mergeCookie(mergeCookie(data.cookie || "", saved.cookie || {}), tpl.cookie || {});
        }
        const response = await fetchJSON(AD, body, adCookie, tpl.headers);
        qlog("广告", "请求身份：" + variant + "+直连，" + (tpl.headers ? "已捕获原生头[" + Object.keys(tpl.headers).join(",") + "]" : "内置原生头") + "，广告位 " + config.channel + "，模板：" + (perChannel ? "同广告位" : "通用（非同广告位捕获）"));
        if (response.cookie) {
            qlog("广告", "响应 cookie 含 qz_gdt：" + (String(response.cookie).indexOf("qz_gdt") !== -1 ? "有" : "无") + "，长度 " + String(response.cookie).length);
            tpl.resp_cookie = response.cookie;
            if (perChannel) saved.templates[config.channel] = tpl;
            else saved.resp_cookie = response.cookie;
            write(QA, saved);
        }
        const positions = response.rpt_msg_pos_ad_info || [];
        for (const position of positions) {
            for (const ad of position.rpt_msg_ad_info || []) {
                const token = ad.base && ad.base.verify_str;
                if (!token) continue;
                let custom = ad.custom_param || {};
                if (typeof custom === "string") {
                    try { custom = JSON.parse(custom); } catch (e) { custom = {}; }
                }
                const gold = custom.vip_earning_gold || ad.ui && ad.ui.vip_earning_gold || 0;
                qlog("广告", "取牌成功（" + variant + "），广告位 " + config.channel + (gold ? "，奖励 " + gold : ""));
                return { token, gold };
            }
        }
        lastDetail = positions.map(p => "pos=" + (p.pos_id || "?") + ",ret=" + (p.ret === undefined ? "?" : p.ret) + ",ads=" + (p.rpt_msg_ad_info || []).length + (p.msg ? ",msg=" + p.msg : "")).join("|") || "ret=" + response.ret + ",msg=" + (response.msg || "无广告位");
        qlog("广告", "空填充（" + variant + "）：" + lastDetail);
    }
    const todayKey = new Date().toDateString();
    if (data.ad_diag !== todayKey) {
        data.ad_diag = todayKey;
        $notify("QQ音乐-广告无填充", "广告位 " + config.channel, lastDetail);
    }
    throw new Error("广告位未返回有效令牌：" + lastDetail);
}

function taskResult(response) {
    const req = response && response.req_0;
    const result = req && req.data;
    if (!response || response.code !== 0 || !req || req.code !== 0 || !result || result.retCode !== 0) {
        const msg = result && (result.retMsg || result.msg || result.errMsg || result.message) || req && req.msg || "";
        const keys = result ? Object.keys(result).join(",") : "";
        throw new Error("任务接口 code=" + (req ? req.code : response && response.code) + " ret=" + (result && result.retCode) + (msg ? " msg=" + msg : "") + (keys ? " 字段[" + keys + "]" : ""));
    }
    return result;
}

function mergeTask(task, result) {
    if (result.taskStatusInfo) Object.assign(task, result.taskStatusInfo);
    return Array.isArray(result.adTaskList) ? result.adTaskList : [];
}

async function reportTask(data, task, actDataExt, actData) {
    const param = { actID: task._actID || "Z1NRf2o", taskID: task.ID, actData: actData || 1, fromID: "points" };
    if (actDataExt) param.actDataExt = actDataExt;
    const result = taskResult(await appPost(data, "TaskActDataReport", {
        module: "music.activeCenter.ActTaskNewSvr",
        method: "TaskActDataReport",
        param
    }));
    return { result, chained: mergeTask(task, result) };
}

async function awardTask(data, task) {
    qlog("领奖", "开始领取：" + (task.Name || task.ID));
    const result = taskResult(await appPost(data, "AwardTaskPrize", {
        module: "music.activeCenter.ActTaskNewSvr",
        method: "AwardTaskPrize",
        param: { actID: task._actID || "Z1NRf2o", TaskID: task.ID }
    }));
    qlog("领奖", (task.Name || task.ID) + " 领取成功，+" + Number(result.awardValue || 0));
    return { result, chained: mergeTask(task, result) };
}

async function runVideo(data, task) {
    const config = adConfig(task);
    if (!config) throw new Error("未下发广告位");
    const ad = await getAdToken(data, config);
    const extra = {};
    if (config.ecpm) {
        extra.EcpmToken = ad.token;
        extra.RewardGold = String(ad.gold || task.PrizeList && task.PrizeList[0] && task.PrizeList[0].Value || 0);
    } else {
        extra.AdToken = ad.token;
        if (Number(task.Type) === 1003) extra.AdRewardType = "0";
        if (ad.gold) extra.RewardGold = String(ad.gold);
    }
    const outcome = await reportTask(data, task, extra);
    qlog("广告", (task.Name || task.ID) + " 上报成功" + (outcome.result.bAwardPrize ? "，自动发奖 " + Number(outcome.result.awardValue || 0) : "，未自动发奖") + " 字段[" + Object.keys(outcome.result).join(",") + "]");
    return outcome;
}

// ── 广告专用主流程 ──────────────────────────────────────────
const AD_MAX_PER_RUN = 40;    // 单轮最多上报次数（防刷）
const AD_TASK_LIMIT = 8;      // 单个任务单轮最多尝试次数
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

async function queryAdTasks(data) {
    const tasks = await queryTasks(data);   // 复用全量查询 + GetTaskDoubleTasks 缓存
    const out = tasks.filter(function (t) { return adConfig(t) && !taskDone(t) && !excludedTask(t); });
    return out;
}

async function run() {
    const data = read(QK, null);
    if (!data || !data.uin || !data.authst) {
        $notify("QQ音乐广告", "尚未获取凭证", "重新加载重写后，打开一次金币签到页");
        return;
    }
    const lock = Number($prefs.valueForKey("qqmusic_ad_lock") || 0);
    // 运行锁：单轮可能跑数分钟（全量查询+最多40次上报），锁窗须大于单轮时长，
    // 否则每分钟 cron 会在上一轮未结束时再起一轮、重复上报。异常退出未清锁时最多阻塞 10 分钟。
    if (Date.now() - lock < 10 * 60 * 1000) return;
    if (Date.now() < Number(data.ad_cooldown_until || 0)) return;   // 全空冷却中，静默跳过防频控
    $prefs.setValueForKey(String(Date.now()), "qqmusic_ad_lock");
    qlog("广告", "广告任务启动");
    const today = new Date().toDateString();
    // 凭证续期：每天一次（authst 约 3 天有效）
    if (data.last_refresh !== today) {
        try {
            const rr = await refreshKey(data);
            data.last_refresh = today;
            write(QK, data);
            qlog("续期", rr.ok ? "成功" : String(rr.message || "失败"));
        } catch (e) { qlog("续期", "异常：" + errText(e)); }
    }
    const stats = { ok: 0, coins: 0, fail: 0, empty: 0, tried: 0 };
    try {
        const queue = await queryAdTasks(data);
        qlog("广告", "可做广告任务 " + queue.length + " 项");
        const queued = {};
        const emptyChannels = {};
        for (const t of queue) queued[t._actID + ":" + t.ID] = true;
        for (let idx = 0; idx < queue.length && stats.ok < AD_MAX_PER_RUN; idx++) {
            const task = queue[idx];
            if (!task || taskDone(task) || excludedTask(task)) continue;
            const cfg0 = adConfig(task);
            if (!cfg0) continue;
            if (emptyChannels[cfg0.channel]) { stats.empty++; continue; }   // 同广告位已空填充，本轮不再打
            if (Object.keys(emptyChannels).length >= 3) break;   // 单轮最多试 3 个广告位
            const maxTry = Math.min(AD_TASK_LIMIT, Math.max(1, Number(task.TaskMaxTimes || 1) - Number(task.TaskFinishTime || 0)));
            for (let k = 0; k < maxTry && stats.ok < AD_MAX_PER_RUN; k++) {
                stats.tried++;
                let outcome;
                try {
                    outcome = await runVideo(data, task);
                } catch (e) {
                    const text = errText(e);
                    if (/广告模板|无广告位|广告位未返回有效令牌|广告位未返回/.test(text)) {
                        stats.empty++;
                        emptyChannels[cfg0.channel] = true;
                        qlog("广告跳过", (task.Name || task.ID) + "：" + text);
                        break;   // 该广告位无填充 → 换下一个任务
                    }
                    stats.fail++;
                    if (/100024|100028/.test(text)) emptyChannels[cfg0.channel] = true;   // 上报参数校验失败：本轮停打该广告位，防烧模板
                    qlog("广告失败", (task.Name || task.ID) + "：" + text);
                    break;
                }
                stats.ok++;
                stats.coins += Number(outcome.result && outcome.result.awardValue || 0);
                qlog("广告成功", (task.Name || task.ID) + " +" + Number(outcome.result && outcome.result.awardValue || 0));
                for (const next of (outcome.chained || [])) {
                    next._actID = task._actID;
                    const key = next._actID + ":" + next.ID;
                    if (!queued[key]) { queued[key] = true; queue.push(next); }
                }
                if (taskDone(task)) break;
                await sleep(400 + Math.floor(Math.random() * 500));
            }
        }
    } catch (e) {
        qlog("广告失败", "主流程异常：" + errText(e));
    } finally {
        if (stats.ok === 0 && stats.empty > 0) data.ad_cooldown_until = Date.now() + 30 * 60 * 1000;   // 全空冷却 30 分钟
        qlog("广告", "结束：成功 " + stats.ok + " 次 +" + stats.coins + " 金币，空填充 " + stats.empty + "，失败 " + stats.fail);
        // 持久化 doubleCache / ad_diag：不写回的话翻倍缓存每分钟重查、
        // 「无填充」诊断每分钟重复弹（原版 data 只在续期时写回）。
        try { write(QK, data); } catch (e) {}
        flushLogs();
        $prefs.removeValueForKey("qqmusic_ad_lock");
    }

    if (stats.ok > 0) {
        $notify("QQ音乐广告", "本轮 +" + stats.coins + " 金币｜成功 " + stats.ok + " 次", "空填充 " + stats.empty + " 项，失败 " + stats.fail + " 项");
    } else if (stats.empty > 0 && data.ad_diag !== today) {
        data.ad_diag = today;
        write(QK, data);
        $notify("QQ音乐广告", "无广告填充", "可做 " + stats.empty + " 项均无广告位；检查模板是否过期（App 里重开一次视频任务页）或换网络重试");
    }
}

function hash33(text) {
    let hash = 5381;
    for (let i = 0; i < text.length; i++) hash = (hash + (hash << 5) + text.charCodeAt(i)) & 0x7fffffff;
    return hash;
}

function rotateLeft(value, bits) {
    return value << bits | value >>> (32 - bits);
}

function sha1Hex(text) {
    const input = unescape(encodeURIComponent(text));
    const words = [];
    for (let i = 0; i < input.length; i++) words[i >> 2] = (words[i >> 2] || 0) | input.charCodeAt(i) << (24 - i % 4 * 8);
    words[input.length >> 2] = (words[input.length >> 2] || 0) | 0x80 << (24 - input.length % 4 * 8);
    words[((input.length + 8 >> 6) + 1) * 16 - 1] = input.length * 8;
    let h0 = 0x67452301;
    let h1 = 0xefcdab89;
    let h2 = 0x98badcfe;
    let h3 = 0x10325476;
    let h4 = 0xc3d2e1f0;
    const w = new Array(80);
    for (let offset = 0; offset < words.length; offset += 16) {
        for (let i = 0; i < 80; i++) w[i] = i < 16 ? words[offset + i] || 0 : rotateLeft(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
        let a = h0, b = h1, c = h2, d = h3, e = h4;
        for (let i = 0; i < 80; i++) {
            let f, k;
            if (i < 20) {
                f = b & c | ~b & d;
                k = 0x5a827999;
            } else if (i < 40) {
                f = b ^ c ^ d;
                k = 0x6ed9eba1;
            } else if (i < 60) {
                f = b & c | b & d | c & d;
                k = 0x8f1bbcdc;
            } else {
                f = b ^ c ^ d;
                k = 0xca62c1d6;
            }
            const temp = (rotateLeft(a, 5) + f + e + k + w[i]) | 0;
            e = d;
            d = c;
            c = rotateLeft(b, 30);
            b = a;
            a = temp;
        }
        h0 = h0 + a | 0;
        h1 = h1 + b | 0;
        h2 = h2 + c | 0;
        h3 = h3 + d | 0;
        h4 = h4 + e | 0;
    }
    return [h0, h1, h2, h3, h4].map(x => (x >>> 0).toString(16).padStart(8, "0")).join("");
}

function bytesToBase64(bytes) {
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let output = "";
    for (let i = 0; i < bytes.length; i += 3) {
        const a = bytes[i], b = i + 1 < bytes.length ? bytes[i + 1] : 0, c = i + 2 < bytes.length ? bytes[i + 2] : 0;
        const value = a << 16 | b << 8 | c;
        output += chars[value >>> 18 & 63] + chars[value >>> 12 & 63];
        output += i + 1 < bytes.length ? chars[value >>> 6 & 63] : "=";
        output += i + 2 < bytes.length ? chars[value & 63] : "=";
    }
    return output;
}

function zzcSign(payload) {
    const hash = sha1Hex(payload).toUpperCase();
    const one = [23, 14, 6, 36, 16, 7, 19].map(i => hash[i]).join("");
    const two = [16, 1, 32, 12, 19, 27, 8, 5].map(i => hash[i]).join("");
    const scramble = [89, 39, 179, 150, 218, 82, 58, 252, 177, 52, 186, 123, 120, 64, 242, 133, 143, 161, 121, 179];
    const bytes = scramble.map((value, i) => value ^ parseInt(hash.slice(i * 2, i * 2 + 2), 16));
    return ("zzc" + one + bytesToBase64(bytes).replace(/[\\/+=]/g, "") + two).toLowerCase();
}

if (typeof $request !== "undefined") {
    capture().catch(e => console.log("[QQMusic] capture error: " + e)).finally(() => { flushLogs(); $done({}); });
} else {
    run().catch(e => {
        console.log("[QQMusic] task error: " + e);
        qlog("失败", errText(e));
        $notify("QQ音乐", "任务未完成", errText(e));
    }).finally(() => $done());
}
