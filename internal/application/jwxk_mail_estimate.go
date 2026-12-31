package application

import (
	"fmt"
	"math"
	"time"

	"github.com/RekaYOO/NEU-JWXT-Toolkit/internal/academic"
)

// 只保留模型的竞争者每门预算，不缓存个人余额、投点或提交材料。
type weightMailModel struct {
	perEntry float64
	rough    bool
	at       time.Time
}

func weightMailModelFromTask(state map[string]any) weightMailModel {
	return weightMailModel{perEntry: academic.Number(state["points_per_entry"]), rough: state["estimate_rough"] == true, at: time.Now()}
}

func (runtime *Runtime) pinnedModel(term, batch string) weightMailModel {
	value, _ := runtime.weightMailModels.Load([2]string{term, batch})
	model, _ := value.(weightMailModel)
	if time.Since(model.at) > time.Hour {
		return weightMailModel{}
	}
	return model
}

func (runtime *Runtime) rememberWeightBudget(batch string, budget, roster map[string]any) {
	term := academic.Text(budget["term_code"])
	total, ok := mailMarketNumber(budget["total"])
	if term == "" || !ok {
		return
	}
	known := budget["usage_known"] == true
	if !known {
		// 学校仅提供余额时，只能与同轮完整志愿合并，不能把余额当总额。
		if roster["complete"] != true || roster["term_code"] != term || roster["selection_type_code"] != "04" {
			return
		}
		total, ok = mailMarketNumber(budget["remaining"])
		if !ok {
			return
		}
		for _, row := range jwxkArchiveRows(roster["volunteered"]) {
			if row["current_batch_record"] != true {
				continue
			}
			points, valid := mailMarketNumber(row["devoted_weight"])
			if !valid || points == 0 {
				return
			}
			total += points
		}
	}
	minimum := academic.Number(budget["minimum"])
	if minimum <= 0 || total < minimum {
		return
	}
	grade := academic.Number(budget["grade_size"])
	model := weightMailModel{perEntry: total, rough: true, at: time.Now()}
	if grade > 0 && budget["market_bidders"] != nil && budget["market_peak"] != nil {
		entries, mismatch := academic.WeightEntriesPerStudent(academic.Number(budget["market_bidders"])/grade, math.Floor(total/minimum), academic.Number(budget["market_peak"]) > grade)
		model.perEntry, model.rough = total/entries, mismatch || !known
	}
	runtime.weightMailModels.Store([2]string{term, batch}, model)
}

// 推荐点数的情景成功率不能套用在其他点数上。旧任务只沿用同一教学班的当前竞争尺度。
func (model weightMailModel) estimate(points, count, capacity float64, rec map[string]any) string {
	if points <= 0 || capacity <= 0 || count < capacity {
		return ""
	}
	probability, ok := academic.CurrentWeightProbability(points, model.perEntry, count, capacity)
	if !ok {
		scale := academic.Number(academic.Object(rec["scenario_scales"])["current"])
		if scales, typed := rec["scenario_scales"].(map[string]float64); typed {
			scale = scales["current"]
		}
		if !(scale > 0) || math.IsInf(scale, 0) {
			return "预估成功率暂不可用"
		}
		probability, model.rough = -math.Expm1(-points/scale), true
	}
	label := "预估成功率 "
	if model.rough {
		label = "粗估成功率 "
	}
	if probability >= 0.9995 {
		return label + ">99.9%"
	}
	return fmt.Sprintf("%s%.1f%%", label, probability*100)
}
