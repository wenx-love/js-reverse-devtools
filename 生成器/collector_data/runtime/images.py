"""图片型接口：每页返回的是名单图片，可能附带一组编号。图片存到 响应数据/images/，每个编号一行记录。"""
import re
import urllib.parse

from ..writers.atomic import when_released
from .paging import dig
from .responses import raw_bytes

_IMAGE_URL = re.compile(r"\.(jpe?g|png|gif|webp|bmp|svg)(?:[?#]|$)", re.I)
_IMAGE_KEY = re.compile(r"image|img|pic|picture|photo|cover|thumb", re.I)
_LIST_KEYS = ("list", "ids", "idlist", "studentids", "items", "values")
_MAX_IMAGES = 8


def _plain(key):
    return re.sub(r"[^a-z0-9]", "", str(key).lower())


def _is_image(value):
    text = value.strip() if isinstance(value, str) else ""
    return bool(text and len(text) <= 2000 and _IMAGE_URL.search(text) and text.startswith(("http://", "https://", "//", "/")))


def _walk(obj, depth=0):
    """逐层交出 (字段名, 值)，不进数组。"""
    if depth > 5 or not isinstance(obj, dict):
        return
    for key, value in obj.items():
        yield key, value
        yield from _walk(value, depth + 1)


def image_urls(payload, spec):
    """响应里的图片地址：先按 imageSpec 的 urlPath 取，取不到再按字段名和后缀找。"""
    value = dig(payload, spec["urlPath"]) if spec.get("urlPath") else None
    known = [v.strip() for v in (value if isinstance(value, list) else [value]) if isinstance(v, str) and v.strip()]
    if known:
        return known
    found = []
    for key, value in _walk(payload):
        if _is_image(value):
            found.append(value.strip())
        elif isinstance(value, list) and value and all(map(_is_image, value)) and _IMAGE_KEY.search(_plain(key)):
            found += [v.strip() for v in value]
    return list(dict.fromkeys(found))


def _numbers(payload, spec):
    """图片附带的编号列表（如学生 ID），返回（编号, 字段名）。"""
    def scalars(value):
        return isinstance(value, list) and value and all(isinstance(x, (str, int, float)) and not isinstance(x, bool) for x in value)

    name = spec.get("itemField")
    value = dig(payload, spec["itemsPath"]) if spec.get("itemsPath") else None
    if scalars(value):
        return value, name or "id"
    lists = [(len(v), k, v) for k, v in _walk(payload) if scalars(v) and _plain(k) in _LIST_KEYS]
    if lists:
        _, key, value = max(lists, key=lambda x: x[0])
        return value, name or str(key)
    return [], name or "id"


def _extension(data, content_type, url):
    """图片的扩展名：先看内容，再看类型，最后看地址。"""
    for head, ext in ((b"\x89PNG\r\n\x1a\n", ".png"), (b"\xff\xd8\xff", ".jpg"), (b"GIF87a", ".gif"), (b"GIF89a", ".gif"),
                      (b"BM", ".bmp")):
        if data.startswith(head):
            return ext
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    for kind, ext in (("image/png", ".png"), ("image/jpeg", ".jpg"), ("image/jpg", ".jpg"), ("image/gif", ".gif"),
                      ("image/webp", ".webp"), ("image/bmp", ".bmp"), ("image/svg+xml", ".svg")):
        if kind in (content_type or "").lower():
            return ext
    found = _IMAGE_URL.search(urllib.parse.urlparse(str(url or "")).path)
    return "." + found.group(1).lower().replace("jpeg", "jpg") if found else ".img"


class ImagePages:
    def __init__(self, config, network):
        self.config, self.network = config, network

    def _download(self, session, url, page, suffix):
        """存下一张图，返回相对 响应数据 的路径；失败只提醒，记录里仍留着 imageUrl。"""
        full = urllib.parse.urljoin(self.config.api_url or self.config.page_url, str(url))
        try:
            resp = self.network.get(session, full, headers={
                "User-Agent": self.config.user_agent, "Referer": self.config.page_url,
                "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8"})
        except Exception as exc:
            print(f"提醒：第 {page} 页图片下载出错（{url}）：{exc}")
            return ""
        data = raw_bytes(resp)
        if resp.status_code != 200 or not data:
            why = "图片为空" if resp.status_code == 200 else f"图片下载失败（HTTP {resp.status_code}）"
            print(f"提醒：第 {page} 页{why}：{url}")
            return ""
        folder = self.config.output_dir / "images"
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / f"page-{page}{suffix}{_extension(data, resp.headers.get('content-type', ''), url)}"
        draft = path.with_name(path.name + ".tmp")
        try:
            draft.write_bytes(data)
            when_released(lambda: draft.replace(path))
        except OSError as exc:
            print(f"提醒：第 {page} 页图片写不进 {path.name}：{exc}")
            return ""
        return f"images/{path.name}"

    def rows(self, payload, page, urls, session):
        """这一页的记录：每个编号一行；没有编号就每页一行。"""
        saved = [self._download(session, url, page, "" if len(urls) == 1 else f"-{i}")
                 for i, url in enumerate(urls[:_MAX_IMAGES], 1)]
        common = {"page": page, "imageUrl": urls[0], "imageFile": saved[0]}
        if len(urls) > 1:
            common.update(imageUrls=urls, imageFiles=saved)
        numbers, name = _numbers(payload, self.config.image_spec or {})
        rows = [{name: number, **common} for number in numbers] or [common]
        if saved[0]:
            print(f"第 {page} 页图片已保存：{saved[0]}（本页 {len(rows)} 条）")
        else:
            print(f"提醒：第 {page} 页图片未保存，已保留 imageUrl：{urls[0]}")
        return rows
