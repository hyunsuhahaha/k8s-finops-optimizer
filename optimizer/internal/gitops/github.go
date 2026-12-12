package gitops

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// GitHub is a minimal REST client. The token is never logged or returned.
type GitHub struct {
	Owner, Repo, Base string
	token             string
	HTTP              *http.Client
	API               string
}

func NewGitHub(owner, repo, base, token string) *GitHub {
	return &GitHub{Owner: owner, Repo: repo, Base: base, token: token, HTTP: &http.Client{Timeout: 60 * time.Second}, API: "https://api.github.com"}
}

func (g *GitHub) Configured() bool { return g.token != "" && g.Owner != "" && g.Repo != "" }

func (g *GitHub) do(ctx context.Context, method, path string, body, out any) error {
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, g.API+path, rd)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+g.token)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	resp, err := g.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return fmt.Errorf("github %s %s: %d %s", method, path, resp.StatusCode, strings.TrimSpace(string(b)))
	}
	if out != nil {
		return json.NewDecoder(resp.Body).Decode(out)
	}
	return nil
}

func (g *GitHub) repoPath(p string) string { return fmt.Sprintf("/repos/%s/%s%s", g.Owner, g.Repo, p) }

// HeadSHA returns the current commit of the base branch.
func (g *GitHub) HeadSHA(ctx context.Context) (string, error) {
	var r struct {
		Object struct{ SHA string } `json:"object"`
	}
	err := g.do(ctx, "GET", g.repoPath("/git/ref/heads/"+g.Base), nil, &r)
	return r.Object.SHA, err
}

type File struct {
	Content []byte
	SHA     string // blob sha, required for updates
}

func (g *GitHub) GetFile(ctx context.Context, path, ref string) (*File, error) {
	var r struct {
		Content string `json:"content"`
		SHA     string `json:"sha"`
	}
	if err := g.do(ctx, "GET", g.repoPath("/contents/"+path+"?ref="+ref), nil, &r); err != nil {
		return nil, err
	}
	b, err := base64.StdEncoding.DecodeString(strings.ReplaceAll(r.Content, "\n", ""))
	return &File{Content: b, SHA: r.SHA}, err
}

func (g *GitHub) CreateBranch(ctx context.Context, name, sha string) error {
	return g.do(ctx, "POST", g.repoPath("/git/refs"), map[string]string{"ref": "refs/heads/" + name, "sha": sha}, nil)
}

func (g *GitHub) DeleteBranch(ctx context.Context, name string) error {
	return g.do(ctx, "DELETE", g.repoPath("/git/refs/heads/"+name), nil, nil)
}

func (g *GitHub) PutFile(ctx context.Context, branch, path, blobSHA, message string, content []byte) error {
	return g.do(ctx, "PUT", g.repoPath("/contents/"+path), map[string]string{
		"message": message, "content": base64.StdEncoding.EncodeToString(content), "sha": blobSHA, "branch": branch,
	}, nil)
}

type PR struct {
	Number         int        `json:"number"`
	Title          string     `json:"title"`
	State          string     `json:"state"`
	HTMLURL        string     `json:"html_url"`
	Body           string     `json:"body"`
	MergedAt       *time.Time `json:"merged_at"`
	MergeCommitSHA string     `json:"merge_commit_sha"`
	CreatedAt      time.Time  `json:"created_at"`
	Head           struct {
		Ref string `json:"ref"`
	} `json:"head"`
}

func (g *GitHub) CreatePR(ctx context.Context, title, head, body string) (*PR, error) {
	var pr PR
	err := g.do(ctx, "POST", g.repoPath("/pulls"), map[string]any{"title": title, "head": head, "base": g.Base, "body": body, "maintainer_can_modify": true}, &pr)
	return &pr, err
}

func (g *GitHub) GetPR(ctx context.Context, n int) (*PR, error) {
	var pr PR
	err := g.do(ctx, "GET", g.repoPath(fmt.Sprintf("/pulls/%d", n)), nil, &pr)
	return &pr, err
}

// ListPRs returns optimizer PRs (head branch prefix "optimizer/") in the given state.
func (g *GitHub) ListPRs(ctx context.Context, state string) ([]PR, error) {
	var all, page []PR
	for p := 1; p <= 5; p++ {
		page = nil
		if err := g.do(ctx, "GET", g.repoPath(fmt.Sprintf("/pulls?state=%s&per_page=100&page=%d", state, p)), nil, &page); err != nil {
			return nil, err
		}
		for _, pr := range page {
			if strings.HasPrefix(pr.Head.Ref, "optimizer/") {
				all = append(all, pr)
			}
		}
		if len(page) < 100 {
			break
		}
	}
	return all, nil
}

func (g *GitHub) Comment(ctx context.Context, pr int, body string) error {
	return g.do(ctx, "POST", g.repoPath(fmt.Sprintf("/issues/%d/comments", pr)), map[string]string{"body": body}, nil)
}

type IssueComment struct {
	ID        int64     `json:"id"`
	Body      string    `json:"body"`
	CreatedAt time.Time `json:"created_at"`
	HTMLURL   string    `json:"html_url"`
}

// EditComment replaces the body of an existing issue/PR comment (edits do not notify watchers).
func (g *GitHub) EditComment(ctx context.Context, id int64, body string) error {
	return g.do(ctx, "PATCH", g.repoPath(fmt.Sprintf("/issues/comments/%d", id)), map[string]string{"body": body}, nil)
}

func (g *GitHub) Comments(ctx context.Context, pr int) ([]IssueComment, error) {
	var cs []IssueComment
	err := g.do(ctx, "GET", g.repoPath(fmt.Sprintf("/issues/%d/comments?per_page=100", pr)), nil, &cs)
	return cs, err
}

// Checkout downloads the repository tarball at sha and extracts it into a temp directory.
// Caller removes the returned directory.
func (g *GitHub) Checkout(ctx context.Context, sha string) (string, error) {
	req, _ := http.NewRequestWithContext(ctx, "GET", g.API+g.repoPath("/tarball/"+sha), nil)
	req.Header.Set("Authorization", "Bearer "+g.token)
	resp, err := g.HTTP.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return "", fmt.Errorf("tarball: HTTP %d", resp.StatusCode)
	}
	gz, err := gzip.NewReader(resp.Body)
	if err != nil {
		return "", err
	}
	dir, err := os.MkdirTemp("", "gitops-")
	if err != nil {
		return "", err
	}
	tr := tar.NewReader(gz)
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			os.RemoveAll(dir)
			return "", err
		}
		// strip the "<owner>-<repo>-<sha>/" prefix; reject path traversal
		parts := strings.SplitN(h.Name, "/", 2)
		if len(parts) < 2 || parts[1] == "" || strings.Contains(parts[1], "..") {
			continue
		}
		dst := filepath.Join(dir, filepath.FromSlash(parts[1]))
		switch h.Typeflag {
		case tar.TypeDir:
			os.MkdirAll(dst, 0o755)
		case tar.TypeReg:
			os.MkdirAll(filepath.Dir(dst), 0o755)
			f, err := os.Create(dst)
			if err != nil {
				os.RemoveAll(dir)
				return "", err
			}
			_, err = io.Copy(f, io.LimitReader(tr, 10<<20))
			f.Close()
			if err != nil {
				os.RemoveAll(dir)
				return "", err
			}
		}
	}
	return dir, nil
}
