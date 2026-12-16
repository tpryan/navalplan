package handlers

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"app/internal/agent"
	"app/internal/model"
	"app/internal/store"

	"google.golang.org/api/idtoken"
)

// DBStore defines the database operations required by HTTP handlers.
type DBStore interface {
	// Voyages
	ListVoyages(ctx context.Context, personID int64, limit, offset int) ([]model.Voyage, error)
	CreateVoyage(ctx context.Context, v *model.Voyage) error
	GetVoyage(ctx context.Context, id int64) (*model.Voyage, error)
	UpdateVoyage(ctx context.Context, v *model.Voyage) error
	DeleteVoyage(ctx context.Context, id int64) error
	UpdateVoyageSharing(ctx context.Context, id int64, enable bool) (string, error)
	UpdateVoyageCheckin(ctx context.Context, id int64, lat, lng float64, location string) error
	UpdateVoyageDates(ctx context.Context, id int64, start, end *time.Time) error
	UpdateVoyageConfig(ctx context.Context, id int64, radius int, unit string) error
	GetVoyageByToken(ctx context.Context, token string) (*model.Voyage, error)

	// Days
	ListDays(ctx context.Context, voyageID int64, limit, offset int) ([]model.VoyageDay, error)
	ListLandfallDays(ctx context.Context, voyageID int64) ([]model.VoyageDay, error)
	CreateDay(ctx context.Context, d *model.VoyageDay) error
	GetDay(ctx context.Context, id int64) (*model.VoyageDay, error)
	GetDayByDate(ctx context.Context, voyageID int64, date time.Time) (*model.VoyageDay, error)
	GetPreviousDay(ctx context.Context, voyageID int64, beforeDate time.Time) (*model.VoyageDay, error)
	DeletePassagePoints(ctx context.Context, voyageID int64) error
	UpdateDay(ctx context.Context, d *model.VoyageDay) error
	UpdateDayStopovers(ctx context.Context, dayID int64, stopovers model.StopoverList) error
	DeleteDay(ctx context.Context, id int64) error
	ListAllFutureDays(ctx context.Context) ([]model.VoyageDay, error)
	ListDaysInWindow(ctx context.Context, days int) ([]model.VoyageDay, error)

	// Briefings
	GetBriefing(ctx context.Context, dayID int64) (*model.Briefing, error)
	GetNearbyBriefing(ctx context.Context, lat, lng float64) (*model.Briefing, error)
	ListVoyageBriefings(ctx context.Context, voyageID int64) ([]model.Briefing, error)
	CreateBriefing(ctx context.Context, b *model.Briefing) error
	UpsertSafetyAlerts(ctx context.Context, dayID int64, alerts model.RawJSON) error
	UpsertWeatherBriefing(ctx context.Context, dayID int64, weather model.WeatherSummary) error

	// Guides & Maps
	GetVoyageGuide(ctx context.Context, voyageID int64) (*model.VoyageGuide, error)
	CreateVoyageGuide(ctx context.Context, g *model.VoyageGuide) error
	SaveVoyageMap(ctx context.Context, voyageID int64, data []byte) error
	GetVoyageMap(ctx context.Context, voyageID int64) ([]byte, error)

	// Recommendations
	ListVoyageRecommendations(ctx context.Context, voyageID int64) ([]model.VoyageRecommendation, error)
	CreateVoyageRecommendation(ctx context.Context, r *model.VoyageRecommendation) error
	DeleteVoyageRecommendations(ctx context.Context, voyageID int64) error

	// People & Auth
	FindPersonByGoogleID(ctx context.Context, googleID string) (*model.Person, error)
	FindPersonByEmail(ctx context.Context, email string) (*model.Person, error)
	GetPersonByID(ctx context.Context, id int64) (*model.Person, error)
	CreatePerson(ctx context.Context, googleID, email, name string, pictureURL *string, invitedBy *int64, isAdmin bool) (*model.Person, error)
	ListPeople(ctx context.Context, expired bool, limit, offset int) ([]model.Person, error)
	CountPeople(ctx context.Context, expired bool) (int, error)
	UpdatePersonName(ctx context.Context, id int64, name string) error
	UpdatePersonExpiration(ctx context.Context, id int64, expiresAt *time.Time) error

	// Invitations
	GetInvitation(ctx context.Context, email string) (*model.Invitation, error)
	CreateInvitation(ctx context.Context, email string, invitedBy int64, isAdmin bool, expiresAt *time.Time) error
	DeleteInvitation(ctx context.Context, email string) error
	ListInvitations(ctx context.Context) ([]model.Invitation, error)

	// Sessions
	CreateSession(ctx context.Context, token string, personID int64, expiresAt time.Time) error
	GetSession(ctx context.Context, token string) (*model.Session, error)
	DeleteSession(ctx context.Context, token string) error

	// Discovery / Regions
	ListRegionsByMonth(ctx context.Context, month int) ([]model.RegionWithSeasonality, error)
	UpsertRegion(ctx context.Context, region *model.SailingRegion) error
	UpsertSeasonality(ctx context.Context, seasonality *model.RegionSeasonality) error
	DeleteSeasonality(ctx context.Context, regionID int, month int) error

	// Tracks
	CreateVoyageTrack(ctx context.Context, t *model.VoyageTrack) error
	GetVoyageTrack(ctx context.Context, id string) (*model.VoyageTrack, error)
	ListVoyageTracks(ctx context.Context, voyageID int64) ([]model.VoyageTrack, error)
	ListDayTracks(ctx context.Context, dayID int64) ([]model.VoyageTrack, error)
	DeleteVoyageTrack(ctx context.Context, id string) error
	UpdateVoyageTrackDebrief(ctx context.Context, id string, debrief model.RawJSON) error
	UpdateVoyageTrackName(ctx context.Context, id string, name string) error
}

var _ DBStore = (*store.DB)(nil)

// Handler holds dependencies for HTTP handlers.
type Handler struct {
	DB           DBStore
	ContentDir   string
	AgentURL     string
	AgentClient  *http.Client
	HealthClient *http.Client
	Agent        *agent.AgentRunner
	Resolver     agent.Resolver
	ResearchSem  chan struct{}

	muHealth        sync.RWMutex
	lastHealthCheck time.Time
	lastHealthErr   error

	recHub      eventHub[model.VoyageRecommendation]
	progressHub eventHub[model.ProgressEvent]

	muActiveJobs sync.Mutex
	activeJobs   map[string]struct{}
}

// New creates a new Handler with the given dependencies.
func New(db DBStore, contentDir string, agentURL string, resolver agent.Resolver) *Handler {
	var client *http.Client
	var err error
	if agentURL != "" && strings.Contains(agentURL, "run.app") {
		client, err = idtoken.NewClient(context.Background(), agentURL)
		if err != nil {
			slog.Error("Failed to create authenticated agent client", "error", err)
			client = &http.Client{
				Transport: &http.Transport{
					MaxIdleConns:        100,
					MaxIdleConnsPerHost: 20,
				},
			}
		} else {
			client.Timeout = 0
			if transport, ok := client.Transport.(*http.Transport); ok {
				transport.MaxIdleConns = 100
				transport.MaxIdleConnsPerHost = 20
			}
		}
	} else {
		client = &http.Client{
			Transport: &http.Transport{
				DisableKeepAlives: true,
			},
		}
	}
	if resolver == nil {
		resolver = &agent.StaticResolver{BaseURL: agentURL}
	}
	agentRunner := &agent.AgentRunner{Client: client, Resolver: resolver}
	reRunner, err := agent.NewReasoningEngineRunner(context.Background())
	if err != nil {
		slog.Warn("Failed to initialize Reasoning Engine runner", "error", err)
	} else {
		agentRunner.ReasoningEngine = reRunner
	}
	healthClient := &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			MaxIdleConns:        10,
			MaxIdleConnsPerHost: 5,
		},
	}
	return &Handler{
		DB:           db,
		ContentDir:   contentDir,
		AgentURL:     agentURL,
		AgentClient:  client,
		HealthClient: healthClient,
		Agent:        agentRunner,
		Resolver:     resolver,
		ResearchSem:  make(chan struct{}, 10),
		recHub:       newEventHub[model.VoyageRecommendation](100),
		progressHub:  newEventHub[model.ProgressEvent](30),
		activeJobs:   make(map[string]struct{}),
	}
}

func (h *Handler) tryClaimJob(key string) bool {
	h.muActiveJobs.Lock()
	defer h.muActiveJobs.Unlock()
	if _, ok := h.activeJobs[key]; ok {
		return false
	}
	h.activeJobs[key] = struct{}{}
	return true
}

func (h *Handler) releaseJob(key string) {
	h.muActiveJobs.Lock()
	defer h.muActiveJobs.Unlock()
	delete(h.activeJobs, key)
}

func (h *Handler) CheckAgentHealth(ctx context.Context) error {
	if h.AgentURL == "" {
		return nil
	}
	if strings.HasPrefix(h.AgentURL, "projects/") && strings.Contains(h.AgentURL, "/reasoningEngines/") {
		return nil
	}
	h.muHealth.RLock()
	if time.Since(h.lastHealthCheck) < 10*time.Second {
		err := h.lastHealthErr
		h.muHealth.RUnlock()
		return err
	}
	h.muHealth.RUnlock()
	h.muHealth.Lock()
	defer h.muHealth.Unlock()
	if time.Since(h.lastHealthCheck) < 10*time.Second {
		return h.lastHealthErr
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	url := h.AgentURL + "/health"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		h.lastHealthCheck = time.Now()
		h.lastHealthErr = err
		return err
	}
	client := h.HealthClient
	if client == nil {
		client = h.AgentClient
	}
	resp, err := client.Do(req)
	if err != nil {
		h.lastHealthCheck = time.Now()
		h.lastHealthErr = err
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		err := fmt.Errorf("agent returned non-200 status: %d", resp.StatusCode)
		h.lastHealthCheck = time.Now()
		h.lastHealthErr = err
		return err
	}
	h.lastHealthCheck = time.Now()
	h.lastHealthErr = nil
	return nil
}

func writeError(w http.ResponseWriter, code int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(map[string]string{"error": msg})
}

func (h *Handler) authorizedVoyage(w http.ResponseWriter, r *http.Request) (*model.Voyage, *model.Person, bool) {
	person := GetPersonFromContext(r.Context())
	if person == nil {
		writeError(w, http.StatusUnauthorized, "Unauthorized")
		return nil, nil, false
	}
	voyageID, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeError(w, http.StatusBadRequest, "Invalid Voyage ID")
		return nil, nil, false
	}
	voyage, err := h.DB.GetVoyage(r.Context(), voyageID)
	if err != nil {
		writeError(w, http.StatusNotFound, "Voyage not found")
		return nil, nil, false
	}
	if voyage.PersonID != person.ID {
		writeError(w, http.StatusForbidden, "Unauthorized")
		return nil, nil, false
	}
	return voyage, person, true
}

func (h *Handler) authorizedDay(w http.ResponseWriter, r *http.Request) (*model.VoyageDay, *model.Voyage, *model.Person, bool) {
	person := GetPersonFromContext(r.Context())
	if person == nil {
		writeError(w, http.StatusUnauthorized, "Unauthorized")
		return nil, nil, nil, false
	}
	dayID, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		writeError(w, http.StatusBadRequest, "Invalid Day ID")
		return nil, nil, nil, false
	}
	day, err := h.DB.GetDay(r.Context(), dayID)
	if err != nil {
		writeError(w, http.StatusNotFound, "Day not found")
		return nil, nil, nil, false
	}
	voyage, err := h.DB.GetVoyage(r.Context(), day.VoyageID)
	if err != nil {
		writeError(w, http.StatusNotFound, "Voyage not found")
		return nil, nil, nil, false
	}
	if voyage.PersonID != person.ID {
		writeError(w, http.StatusForbidden, "Unauthorized")
		return nil, nil, nil, false
	}
	return day, voyage, person, true
}
