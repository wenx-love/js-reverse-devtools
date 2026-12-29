/** 这次页面加载里的请求，按先后（列表、字段分析、消息都从这里读；单独一份文件，免得它们互相引用） */
import type { NetworkRequestInfo } from '../../debugger/types.js';

export const requests: NetworkRequestInfo[] = [];

/**
 * 请求是哪里的代码发的：主页面、哪个 Worker 脚本、哪个 iframe 网页。不用编号：刷新以后编号会变，同一个 Worker 脚本开几个算一处
 */
export const placeOf = (r: NetworkRequestInfo): string => (r.target ? r.target.type + ' ' + r.target.url.replace(/^(blob:[a-z][a-z0-9+.-]*:\/\/[^/]*).*$/i, '$1').replace(/[?#][^]*$/, '') : '');
/**
 * 同一处发的才放在一起比（2026-12-29 DeepSeek 复核 R5-F2）：主页面和 Worker 都往 /api/sign 发，各用各的算法，
 * 混在一起就写成「每个请求都换新值」「有两种长度」，都不对
 */
export const samePlace = (a: NetworkRequestInfo, b: NetworkRequestInfo): boolean => a === b || (!a.target && !b.target) || placeOf(a) === placeOf(b);
