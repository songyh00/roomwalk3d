import numpy as np

from backend.floorplan import classes as C
from training.prepare_cubicasa import parse_svg, path_points, rasterize

SVG = """<svg xmlns="http://www.w3.org/2000/svg" width="50" height="50"><g class="Model v1-1">
<g class="Floor"><g class="Floorplan Floor-1">
 <g class="Space Outdoor"><polygon points="0,0 200,0 200,20 0,20"/></g>
 <g class="Space Bedroom"><polygon points="20,30 100,30 100,90 20,90"/><g class="Dimension"><polygon points="0,0 200,0 200,200"/></g></g>
 <g class="Wall External"><polygon points="20,20 100,20 100,30 20,30"/>
  <g class="Door Swing Beside"><polygon points="40,20 60,20 60,30 40,30"/><g class="Panel"><path d="M60,30 q0,20 -20,20 l0,-20Z"/></g></g>
  <g class="Window Regular"><polygon points="70,20 90,20 90,30 70,30"/></g></g>
 <g class="FixedFurnitureSet" transform="matrix(0,1,-1,0,100,60)"><g class="FixedFurniture Sink" transform="matrix(1,0,0,1,5,0)">
  <g class="BoundaryPolygon" fill="none"><rect width="10" height="20"/></g><g class="Direction" style="display: none;"><polygon points="0,0 90,0 90,90"/></g></g></g>
</g></g>
<g class="Floor" style="display: none;"><g class="Floorplan Floor-2" transform="matrix(1,0,0,1,0,0)">
 <g class="Space Hall"><polygon points="120,30 180,30 180,90 120,90"/></g><g class="Railing"><polygon points="120,90 180,90 180,95 120,95"/></g>
 <g class="Stairs"><g class="Flight"><polygon points="130,40 150,40 150,60 130,60"/></g></g>
</g></g></g></svg>"""


def test_svg_to_classes(tmp_path):
    f = tmp_path / "model.svg"
    f.write_text(SVG, encoding="utf-8")
    m = rasterize(parse_svg(f), 120, 200)
    at = lambda x, y: int(m[y, x])
    assert at(150, 10) == C.BACKGROUND  # 야외
    assert at(30, 25) == C.WALL and at(50, 25) == C.DOOR and at(80, 25) == C.WINDOW
    assert at(50, 40) == C.ROOM  # 문 열림 호는 칠하지 않는다
    assert at(90, 70) == C.FIXTURE and at(90, 62) == C.ROOM and at(70, 70) == C.ROOM  # 겹친 transform
    assert at(170, 80) == C.ROOM and at(140, 50) == C.STAIRS and at(150, 93) == C.STAIRS  # 숨은 2층


def area(d):
    x, y = path_points(d)[0].T
    return abs(np.dot(x, np.roll(y, 1)) - np.dot(y, np.roll(x, 1))) / 2


def test_path_commands():
    assert area("M0 0h10v5H0z") == 50
    assert abs(area("M10,0A10,10,0,0,1-10,0Z") - np.pi * 50) < 2
    assert abs(area("M10,0a10,10 0 01-20,0Z") - np.pi * 50) < 2  # 붙어 있는 플래그
    assert abs(area("M0,60A60,60,0,0,0,60,0H0V60Z") - np.pi * 900) < 10
    assert len(path_points("M0,0L1,0L1,1ZM5,5L6,5L6,6Z")) == 2
