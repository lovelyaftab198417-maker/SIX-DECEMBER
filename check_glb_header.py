import struct
data = open('outputs/man-suit-fast/man-suit-fast-32.glb', 'rb').read()
print('Magic:', data[:4])
print('Version:', struct.unpack('<I', data[4:8])[0])
print('Length:', struct.unpack('<I', data[8:12])[0])
print('JSON chunk type:', data[12:16])
print('JSON chunk length:', struct.unpack('<I', data[16:20])[0])
