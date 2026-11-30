# 把一份日报的 JSON 渲染成 Word（.docx）
#   python make_report.py --in 日报.json --out 2026-11-01.docx
#
# JSON 结构：
#   { "date": "2026-11-01", "title": "2026-11-01 日报",
#     "sections": [ { "heading": "今天", "body": "…\n…" } ],
#     "feeds": [ { "name": "…", "at": "…", "text": "…" } ],
#     "stats": { "total": 0, "in": 0, "out": 0 },
#     "affection": 53, "generatedAt": "…" }
import argparse
import json
import os

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn
from docx.shared import Pt, RGBColor

FONT = '微软雅黑'


def set_font(run, size=None, bold=None, color=None):
    run.font.name = FONT
    run._element.rPr.rFonts.set(qn('w:eastAsia'), FONT)
    if size is not None:
        run.font.size = Pt(size)
    if bold is not None:
        run.font.bold = bold
    if color is not None:
        run.font.color.rgb = RGBColor(*color)


def add_body(doc, text):
    for line in str(text).split('\n'):
        line = line.rstrip()
        if line == '':
            continue
        p = doc.add_paragraph()
        p.paragraph_format.space_after = Pt(4)
        p.paragraph_format.line_spacing = 1.4
        run = p.add_run(line)
        set_font(run, 11)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--in', dest='src', required=True)
    parser.add_argument('--out', dest='out', required=True)
    args = parser.parse_args()

    with open(args.src, 'r', encoding='utf-8') as fh:
        data = json.load(fh)

    doc = Document()
    # 正文默认字体也换掉，不然中文会掉回宋体/等线
    normal = doc.styles['Normal']
    normal.font.name = FONT
    normal.font.size = Pt(11)
    normal.element.rPr.rFonts.set(qn('w:eastAsia'), FONT)

    title = doc.add_paragraph()
    title.alignment = WD_ALIGN_PARAGRAPH.CENTER
    set_font(title.add_run(data.get('title') or data.get('date', '日报')), 20, bold=True, color=(0x1F, 0x3A, 0x5F))

    stats = data.get('stats') or {}
    meta = (
        f'{data.get("date", "")}　聊天 {stats.get("total", 0)} 条'
        f'（他 {stats.get("in", 0)} / 我 {stats.get("out", 0)}）'
        f'　好感 {data.get("affection", "?")}/100'
    )
    meta_p = doc.add_paragraph()
    meta_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
    set_font(meta_p.add_run(meta), 9, color=(0x88, 0x88, 0x88))
    doc.add_paragraph()

    for section in data.get('sections', []):
        heading = doc.add_paragraph()
        heading.paragraph_format.space_before = Pt(10)
        heading.paragraph_format.space_after = Pt(6)
        set_font(heading.add_run(section.get('heading', '')), 14, bold=True, color=(0x2B, 0x5E, 0x8C))
        add_body(doc, section.get('body', ''))

    feeds = data.get('feeds') or []
    if feeds:
        heading = doc.add_paragraph()
        heading.paragraph_format.space_before = Pt(14)
        heading.paragraph_format.space_after = Pt(4)
        set_font(heading.add_run('附：今天空间里的动态'), 11, bold=True, color=(0x66, 0x66, 0x66))
        for item in feeds:
            p = doc.add_paragraph()
            p.paragraph_format.space_after = Pt(2)
            who = p.add_run(f'{item.get("name", "")}（{item.get("at", "")}）：')
            set_font(who, 9, color=(0x77, 0x77, 0x77))
            set_font(p.add_run(str(item.get('text', ''))), 9, color=(0x77, 0x77, 0x77))

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    doc.save(args.out)
    print(args.out)


if __name__ == '__main__':
    main()
