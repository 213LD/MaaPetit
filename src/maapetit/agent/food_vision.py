"""Compatibility exports for the former food detector and eating helpers."""
from maapetit.agent.stamina.vision import *
from maapetit.agent.stamina.models import EatDiagnostics, EatFailure, FoodBagBackoff, FoodBagGuard, PreEatTimeout
from maapetit.agent.stamina.engine import dismiss_overeat_confirm, perform_safe_eat
