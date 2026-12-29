"""분할 클래스. Kaggle davidofearth/cubicasa5k 설명에 적힌 순서(0~6)를 따른다."""
BACKGROUND, WALL, DOOR, WINDOW, ROOM, STAIRS, FIXTURE = range(7)
NAMES = ["background", "wall", "door", "window", "room", "stairs_railing", "fixture"]
NUM_CLASSES = 7
IGNORE = 255
# RGB. 미리보기 전용
COLORS = [(255, 255, 255), (40, 40, 40), (230, 60, 50), (50, 130, 230), (205, 232, 214), (235, 190, 90), (170, 140, 200)]
