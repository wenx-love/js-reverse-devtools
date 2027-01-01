/**
 * 2026-12-15（6d 在 bilibili 上看到，9 次里 2 次）：记录着的时候刷新，页面有时加载的是另一版脚本（index-cdc388bf.js → index-e919523e.js）。
 * 记录器的断点按地址下（call-recorder.ts 的 setBreakpointByUrl），新文档里加载了同一个地址的脚本才放得上；换了一版就一个也放不上，请求照发。
 * 面板原来接着写「记录着的 N 个函数一次都没有被调用：算它的函数不在记录着的函数里……再发请求也一样」，在这种情况下是错的：那些函数这次
 * 根本不会被调用，在这个页面上重新记录就记得到。
 *
 * 这里只看按地址下的断点（http(s) 脚本）：地址在这次加载里没有解析过的，断点就放不上。按 CDP 哈希、按脚本编号下的不在这里算
 * （不知道的不说成放不上）。
 */
export interface RecGone {
  /** 设上了断点、这次放不上的函数有几个 */
  n: number;
  /** 设上了断点的函数都放不上 */
  all: boolean;
  /** 它们所在的脚本地址（按出现的先后，不重复） */
  urls: string[];
}

/**
 * 2027-01-01 用户：「我每次试过一个网站去测试下一个，点击记录加密调用点下一页触发的时候不会触发断点了，插件毫无变化，要再去重新加载才行」。
 * 上一个网页的记录没停就打开了下一个：断点都在上一个网页的脚本里，新网页上一次也停不到，面板却照旧写着「正在记录」。
 * 这里看要不要按现在这个网页重新找函数、重新开始。covered：记录着的函数里这个网页放得上断点的有几个；fresh：这个网页有开始记录时没看过的脚本。
 *   - 另一个网页：有没看过的脚本，或者记录着的函数一个也不在这里。脚本都一样的（整页翻页）接着记；
 *   - 刷新同一个网页：记录着的一个也不在，又有没看过的脚本（换了一版）。只少了几个的可能是点了才加载的，接着记；
 *   - cut：找函数的时候网页换了，看到的脚本不全，有没看过的就重新来
 */
export function needsReplan(x: { samePage: boolean; cut: boolean; fresh: boolean; covered: number }): boolean {
  if (x.cut) return x.fresh;
  return x.samePage ? x.fresh && !x.covered : x.fresh || !x.covered;
}

/** points：记录着的函数（下标和后台的一样，中间可能有空位）；loaded：这次加载解析过的脚本地址 */
export function recGoneOf(points: readonly ({ ok: boolean; url?: string } | undefined)[], loaded: ReadonlySet<string>): RecGone {
  const urls: string[] = [];
  let n = 0;
  let ok = 0;
  for (const m of points) {
    if (!m?.ok) continue;
    ok++;
    if (!m.url || loaded.has(m.url)) continue;
    n++;
    if (!urls.includes(m.url)) urls.push(m.url);
  }
  return { n, all: n > 0 && n === ok, urls };
}
