import sys

from plugins.festival_activities import backend

sys.modules[__name__] = backend
