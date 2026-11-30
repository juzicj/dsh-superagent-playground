import re
src = open(r'C:\Users\YOUR_USER\Desktop\qqbot\_esp32server\firmware\c3\pixel.py', encoding='utf-8').read()
m = re.search(r'BASE = \[(.*?)\n\]', src, re.S)
rows = [list(r) for r in re.findall(r'\"([.#]+)\"', m.group(1))]
print('rows', len(rows), 'widths', sorted(set(len(r) for r in rows)))

# BOW = 熄灯像素
for x in (19,20,21,23,24,25):
    for y in (2,5):
        rows[y][x] = '.'
for x in range(19,26):
    for y in (3,4):
        rows[y][x] = '.'

from PIL import Image
scale = 9
w, h = 32, len(rows)
img = Image.new('RGB', (w*scale, h*scale), (6,8,12))
px = img.load()
for y, r in enumerate(rows):
    for x, ch in enumerate(r):
        if ch == '#':
            for dy in range(scale):
                for dx in range(scale):
                    px[x*scale+dx, y*scale+dy] = (110, 210, 255)
img.save(r'C:\Users\YOUR_USER\Desktop\qqbot\_esp32server\预览-像素小人.png')
print('saved')