package tool

import (
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"google.golang.org/adk/v2/agent"
)

// NauticalToolService aggregates the robust domain logic providers.
type NauticalToolService struct {
	Tides             *TideManager
	Weather           *WeatherProvider
	Sunrise           *SunriseProvider
	Places            *PlacesProvider
	SailingDirections *SailingDirectionsProvider
	Timeline          *TimelineProvider
	Regions           *RegionsProvider
}

// TideRequest represents the input for the GetTides MCP tool.
type TideRequest struct {
	StationID string  `json:"station_id,omitempty" jsonschema:"Optional tide station identifier."`
	Latitude  float64 `json:"latitude" jsonschema:"Latitude in decimal degrees (required)."`
	Longitude float64 `json:"longitude" jsonschema:"Longitude in decimal degrees (required)."`
	Date      string  `json:"date" jsonschema:"Target date in YYYY-MM-DD format (required)."`
}

// McpTideEvent represents a single high or low tide event.
type McpTideEvent struct {
	Time     string  `json:"time"`
	Type     string  `json:"type"`
	HeightFt float64 `json:"height_ft"`
}

// McpTideResponse represents the output for the GetTides MCP tool.
type McpTideResponse struct {
	StationName   string         `json:"station_name"`
	Events        []McpTideEvent `json:"events"`
	Note          string         `json:"note,omitempty"`
	Digest        string         `json:"digest,omitempty"`
	SummaryDigest string         `json:"summary_digest,omitempty"`
}

// WeatherRequest represents the input for the GetWeather MCP tool.
type WeatherRequest struct {
	Coordinates string `json:"coordinates"` // Format: "lat,lng"
	Date        string `json:"date"`
}

// WeatherResponse represents the output for the GetWeather MCP tool.
type WeatherResponse struct {
	Summary          string    `json:"summary"`
	Digest           string    `json:"digest,omitempty"`
	SummaryDigest    string    `json:"summary_digest,omitempty"`
	Timezone         string    `json:"timezone,omitempty"`
	Condition        string    `json:"condition"`
	TempMinF         float64   `json:"temp_min_f"`
	TempMaxF         float64   `json:"temp_max_f"`
	WindSpeedKt      float64   `json:"wind_speed_kt"`
	WindDirection    string    `json:"wind_direction"`
	HourlyTime       []string  `json:"hourly_time,omitempty"`
	HourlyWind       []float64 `json:"hourly_wind"`
	HourlyWindDir    []string  `json:"hourly_wind_dir"`
	HourlyConditions []string  `json:"hourly_conditions"`
	HourlyTemp       []float64 `json:"hourly_temp"`
	HourlyGusts      []float64 `json:"hourly_gusts"`
	HourlyPrecip     []float64 `json:"hourly_precip"`
	HourlyWaveHeight []float64 `json:"hourly_wave_height"`
	HourlyWavePeriod []float64 `json:"hourly_wave_period"`
	HourlyWaveDir    []float64 `json:"hourly_wave_dir"`
	WaveHeightFt     float64   `json:"wave_height_ft"`
	DebugDurationMS  int64     `json:"debug_duration_ms"`
}

// SunriseRequest represents the input for the GetSunriseSunset MCP tool.
type SunriseRequest struct {
	Latitude  float64 `json:"latitude"`
	Longitude float64 `json:"longitude"`
	Date      string  `json:"date"`
}

// SunriseResponse represents the output for the GetSunriseSunset MCP tool.
type SunriseResponse struct {
	Sunrise       string `json:"sunrise"`
	Sunset        string `json:"sunset"`
	TimeZone      string `json:"time_zone"`
	Digest        string `json:"digest,omitempty"`
	SummaryDigest string `json:"summary_digest,omitempty"`
}

// PlacesRequest represents the input for the FindPlacesNearby MCP tool.
type PlacesRequest struct {
	Query     string  `json:"query" jsonschema:"Text query (e.g. 'marinas', 'restaurants') (required)."`
	Latitude  float64 `json:"latitude" jsonschema:"Latitude for location bias in decimal degrees (required)."`
	Longitude float64 `json:"longitude" jsonschema:"Longitude for location bias in decimal degrees (required)."`
	Radius    float64 `json:"radius,omitempty" jsonschema:"Optional search radius in meters (default 5000, max 50000)."`
}

// PlaceDetail represents a single place found by the search.
type PlaceDetail struct {
	Name            string   `json:"name"`
	Type            string   `json:"type"` // Mapped from Google place types and the query; see classifyPlace
	Website         string   `json:"website"`
	Address         string   `json:"address"`
	Latitude        float64  `json:"latitude"`
	Longitude       float64  `json:"longitude"`
	Rating          float64  `json:"rating"`
	UserRatingCount int32    `json:"user_rating_count"`
	BusinessStatus  string   `json:"business_status"`
	DistanceMeters  float64  `json:"distance_meters"`
	GoogleTypes     []string `json:"google_types,omitempty"`
	Details         struct {
		Description string `json:"description"`
		Protection  string `json:"protection"`
		VHF         string `json:"vhf"`
	} `json:"details"`
	References []string `json:"references"`
}

// McpPlacesResponse represents the output for the FindPlacesNearby MCP tool.
type McpPlacesResponse struct {
	Facilities    []PlaceDetail `json:"facilities"`
	Digest        string        `json:"digest,omitempty"`
	SummaryDigest string        `json:"summary_digest,omitempty"`
}

// SafetyRequest represents the input for the GetSafetyAlerts MCP tool.
type SafetyRequest struct {
	Region    string  `json:"region,omitempty" jsonschema:"Optional region or stop label."`
	Latitude  float64 `json:"latitude" jsonschema:"Stop latitude in decimal degrees (required)."`
	Longitude float64 `json:"longitude" jsonschema:"Stop longitude in decimal degrees (required)."`
	RadiusNM  float64 `json:"radius_nm,omitempty" jsonschema:"Optional search radius in nautical miles (defaults to 300 NM)."`
}

// SafetyResponse represents the output for the GetSafetyAlerts MCP tool.
type SafetyResponse struct {
	ActiveHazards []string `json:"active_hazards"`
	SecurityLevel string   `json:"security_level"`
}

// FetchTides routes execution flow to the TideManager.
func (s *NauticalToolService) FetchTides(ctx agent.Context, req TideRequest) (*McpTideResponse, error) {
	if s.Tides == nil {
		return nil, fmt.Errorf("tide service unavailable")
	}

	result, err := s.Tides.GetTides(ctx, TideArgs{
		Latitude:  req.Latitude,
		Longitude: req.Longitude,
		Date:      req.Date,
	})
	if err != nil {
		return nil, err
	}

	res := &McpTideResponse{
		StationName:   result.StationName,
		Note:          result.Note,
		Digest:        result.Digest,
		SummaryDigest: result.SummaryDigest,
	}

	for _, e := range result.Tides {
		res.Events = append(res.Events, McpTideEvent{
			Time:     e.Time,
			Type:     e.Type,
			HeightFt: e.Height,
		})
	}

	return res, nil
}

// FetchWeather fetches real-time weather data.
func (s *NauticalToolService) FetchWeather(ctx agent.Context, req WeatherRequest) (*WeatherResponse, error) {
	if s.Weather == nil {
		return nil, fmt.Errorf("weather service unavailable")
	}

	parts := strings.Split(req.Coordinates, ",")
	if len(parts) != 2 {
		return nil, fmt.Errorf("invalid coordinates format, expected 'lat,lng'")
	}

	lat, err := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64)
	if err != nil {
		return nil, fmt.Errorf("invalid latitude: %v", err)
	}
	lng, err := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
	if err != nil {
		return nil, fmt.Errorf("invalid longitude: %v", err)
	}

	result, err := s.Weather.GetWeatherForecast(ctx, WeatherArgs{
		Latitude:  lat,
		Longitude: lng,
		Date:      req.Date,
	})
	if err != nil {
		return nil, err
	}

	return &WeatherResponse{
		Summary:          fmt.Sprintf("%s with max winds of %.1f kts", result.Condition, result.MaxWindKts),
		Digest:           result.Digest,
		SummaryDigest:    result.SummaryDigest,
		Timezone:         result.Timezone,
		Condition:        result.Condition,
		TempMinF:         result.MinTemp,
		TempMaxF:         result.MaxTemp,
		WindSpeedKt:      result.MaxWindKts,
		WindDirection:    result.WindDirection,
		HourlyTime:       result.HourlyTime,
		HourlyWind:       result.HourlyWind,
		HourlyWindDir:    result.HourlyWindDir,
		HourlyConditions: result.HourlyConditions,
		HourlyTemp:       result.HourlyTemp,
		HourlyGusts:      result.HourlyGusts,
		HourlyPrecip:     result.HourlyPrecip,
		HourlyWaveHeight: result.HourlyWaveHeight,
		HourlyWavePeriod: result.HourlyWavePeriod,
		HourlyWaveDir:    result.HourlyWaveDir,
		WaveHeightFt:     result.WaveHeight,
		DebugDurationMS:  result.DebugDurationMS,
	}, nil
}

// FetchSunriseSunset calculates solar phases.
func (s *NauticalToolService) FetchSunriseSunset(ctx agent.Context, req SunriseRequest) (*SunriseResponse, error) {
	if s.Sunrise == nil {
		return nil, fmt.Errorf("sunrise service unavailable")
	}

	result, err := s.Sunrise.GetSunriseSunset(ctx, SunriseArgs{
		Latitude:  req.Latitude,
		Longitude: req.Longitude,
		Date:      req.Date,
	})
	if err != nil {
		return nil, err
	}

	parseAndFormat := func(tStr string) string {
		t, err := time.Parse("2006-01-02T15:04:05", tStr)
		if err != nil {
			return tStr
		}
		return t.Format("03:04 PM")
	}

	return &SunriseResponse{
		Sunrise:       parseAndFormat(result.Sunrise),
		Sunset:        parseAndFormat(result.Sunset),
		TimeZone:      result.TimeZone,
		Digest:        result.Digest,
		SummaryDigest: result.SummaryDigest,
	}, nil
}

// FetchPlacesNearby finds points of interest.
func (s *NauticalToolService) FetchPlacesNearby(ctx agent.Context, req PlacesRequest) (*McpPlacesResponse, error) {
	if s.Places == nil {
		return nil, fmt.Errorf("places service unavailable")
	}
	req = anchorRequest(ctx, req)

	result, err := s.Places.FindPlaces(ctx, PlacesArgs{
		Query:     req.Query,
		Latitude:  req.Latitude,
		Longitude: req.Longitude,
		Radius:    req.Radius,
	})
	if err != nil {
		slog.WarnContext(ctx, "Places search failed, continuing with empty places", "error", err, "query", req.Query)
		return &McpPlacesResponse{Facilities: nil}, nil
	}

	res := &McpPlacesResponse{
		Digest:        result.Digest,
		SummaryDigest: result.SummaryDigest,
	}
	for _, p := range result.Places {
		detail := PlaceDetail{
			Name:            p.Name,
			Address:         p.Address,
			Latitude:        p.Latitude,
			Longitude:       p.Longitude,
			Rating:          p.Rating,
			UserRatingCount: p.UserRatingCount,
			BusinessStatus:  p.BusinessStatus,
			Website:         p.WebsiteURI,
			DistanceMeters:  p.DistanceMeters,
			GoogleTypes:     p.Types,
		}
		detail.Type = classifyPlace(req.Query, p.Types)
		res.Facilities = append(res.Facilities, detail)
	}

	return res, nil
}

// FetchSafetyAlerts extracts active global navigational warnings and localized security alerts.
func (s *NauticalToolService) FetchSafetyAlerts(ctx agent.Context, req SafetyRequest) (*SafetyResponse, error) {
	hazards, level := fetchSafetyAlerts(ctx, req.Latitude, req.Longitude, req.RadiusNM)
	if hazards == nil {
		hazards = []string{}
	}
	return &SafetyResponse{
		ActiveHazards: hazards,
		SecurityLevel: level,
	}, nil
}

// SailingDirectionsRequest represents the input for the QuerySailingDirections MCP tool.
type SailingDirectionsRequest struct {
	Query     string `json:"query"`
	Territory string `json:"territory,omitempty"`
	TopK      int    `json:"top_k,omitempty"`
}

// CoastPilotRequest represents the input for the QueryCoastPilot MCP tool.
type CoastPilotRequest struct {
	Query string `json:"query"`
	TopK  int    `json:"top_k,omitempty"`
}

// LocalNoticeToMarinersRequest represents the input for the QueryLocalNoticeToMariners MCP tool.
type LocalNoticeToMarinersRequest struct {
	Query string `json:"query"`
	TopK  int    `json:"top_k,omitempty"`
}

// SailingDirectionsResponse represents the output for the QuerySailingDirections MCP tool.
type SailingDirectionsResponse struct {
	Query           string `json:"query"`
	Territory       string `json:"territory"`
	Contexts        string `json:"contexts"`
	DebugDurationMS int64  `json:"debug_duration_ms"`
}

// FetchSailingDirections queries the hydrographic pilot RAG corpora.
func (s *NauticalToolService) FetchSailingDirections(ctx agent.Context, req SailingDirectionsRequest) (*SailingDirectionsResponse, error) {
	if s.SailingDirections == nil {
		return nil, fmt.Errorf("sailing directions service unavailable")
	}

	result, err := s.SailingDirections.QuerySailingDirections(ctx, SailingDirectionsArgs{
		Query:     req.Query,
		Territory: req.Territory,
		TopK:      req.TopK,
	})
	if err != nil {
		return nil, err
	}

	return &SailingDirectionsResponse{
		Query:           result.Query,
		Territory:       result.Territory,
		Contexts:        result.Contexts,
		DebugDurationMS: result.DebugDurationMS,
	}, nil
}

// FetchCoastPilot queries NOAA Coast Pilot volumes.
func (s *NauticalToolService) FetchCoastPilot(ctx agent.Context, req CoastPilotRequest) (*SailingDirectionsResponse, error) {
	if s.SailingDirections == nil {
		return nil, fmt.Errorf("coast pilot service unavailable")
	}

	result, err := s.SailingDirections.QueryCoastPilot(ctx, CoastPilotArgs{
		Query: req.Query,
		TopK:  req.TopK,
	})
	if err != nil {
		return nil, err
	}

	return &SailingDirectionsResponse{
		Query:           result.Query,
		Territory:       result.Territory,
		Contexts:        result.Contexts,
		DebugDurationMS: result.DebugDurationMS,
	}, nil
}

// FetchLocalNoticeToMariners queries weekly USCG Local Notice to Mariners publications.
func (s *NauticalToolService) FetchLocalNoticeToMariners(ctx agent.Context, req LocalNoticeToMarinersRequest) (*SailingDirectionsResponse, error) {
	if s.SailingDirections == nil {
		return nil, fmt.Errorf("local notice to mariners service unavailable")
	}

	result, err := s.SailingDirections.QueryLocalNoticeToMariners(ctx, LocalNoticeToMarinersArgs{
		Query: req.Query,
		TopK:  req.TopK,
	})
	if err != nil {
		return nil, err
	}

	return &SailingDirectionsResponse{
		Query:           result.Query,
		Territory:       result.Territory,
		Contexts:        result.Contexts,
		DebugDurationMS: result.DebugDurationMS,
	}, nil
}

// FetchHeading calculates the heading, distance, compass direction, and evaluates adverse wind conditions.
func (s *NauticalToolService) FetchHeading(ctx agent.Context, req HeadingRequest) (*HeadingResponse, error) {
	if req.FromLatitude == 0 && req.FromLongitude == 0 && req.ToLatitude == 0 && req.ToLongitude == 0 {
		return nil, fmt.Errorf("coordinates must be provided for both origin and destination")
	}
	return CalculateHeadingResult(req), nil
}

// FetchPassageTimeline computes the aligned departure and arrival timeline across both stops.
func (s *NauticalToolService) FetchPassageTimeline(ctx agent.Context, req TimelineRequest) (TimelineResponse, error) {
	if s.Timeline == nil {
		tp := &TimelineProvider{weather: s.Weather, tides: s.Tides, sunrise: s.Sunrise}
		return tp.ComputeTimeline(ctx, req)
	}
	return s.Timeline.ComputeTimeline(ctx, req)
}

// FetchCandidateRegions returns the canonical non-overlapping sailing regions for a given month.
func (s *NauticalToolService) FetchCandidateRegions(ctx agent.Context, req CandidateRegionsArgs) (CandidateRegionsResponse, error) {
	if s.Regions == nil {
		rp := &RegionsProvider{}
		return rp.GetCandidateRegions(ctx, req)
	}
	return s.Regions.GetCandidateRegions(ctx, req)
}
