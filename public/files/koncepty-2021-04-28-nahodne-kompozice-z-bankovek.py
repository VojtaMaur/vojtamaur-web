from PIL import Image
import random

banknote = 1
img = Image.open(r"D:\01_PROJECTS\PROGRAMOVÁNÍ\Python\nahodna_kompozice_z_bankovek\crop\banknote_{}\banknote_{}.jpg".format(banknote, banknote))

for i in range(100):
    left = random.randint(0, img.size[0])
    top = random.randint(0, img.size[1])
    right = left + random.randint(0, img.size[0] - left)
    bottom = top + random.randint(0, img.size[1] - top)

    img_res = img.crop((left, top, right, bottom))

    print(left, top, right, bottom)

    img_res.save(r"D:\01_PROJECTS\PROGRAMOVÁNÍ\Python\nahodna_kompozice_z_bankovek\crop\banknote_{}\banknote_{}_crop_{}.jpg".format(banknote, banknote, i))
    #img_res.show()