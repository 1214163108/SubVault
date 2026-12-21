package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// ---------------------------------------------------------------------------
// Local directory backup transport: files under <dir>/subvault/[<key>/]
// ---------------------------------------------------------------------------

func localDirRoot(message map[string]any) (string, error) {
	cfg, _ := message["config"].(map[string]any)
	if cfg == nil {
		return "", errors.New("缺少本地目录配置")
	}
	raw := strings.TrimSpace(messageText(cfg["dir"]))
	if raw == "" || len(raw) > 1024 || !filepath.IsAbs(raw) {
		return "", errors.New("本地目录必须是绝对路径，例如 D:\\SubVaultBackup")
	}
	root := filepath.Join(filepath.Clean(raw), "subvault")
	key := vaultKeyFrom(message)
	if key != "" && key != "default" {
		root = filepath.Join(root, key)
	}
	return root, nil
}

func localDirWrite(path string, body []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	temp := path + ".tmp-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	if err := os.WriteFile(temp, body, 0o600); err != nil {
		return err
	}
	if err := os.Rename(temp, path); err != nil {
		_ = os.Remove(temp)
		return err
	}
	return nil
}

func localDirStatus(message map[string]any) map[string]any {
	root, err := localDirRoot(message)
	if err != nil {
		return errorResponse(err.Error())
	}
	if err := os.MkdirAll(root, 0o700); err != nil {
		return errorResponse("本地目录不可写：" + err.Error())
	}
	probe := filepath.Join(root, fmt.Sprintf(".probe-%d", time.Now().UnixNano()))
	if err := os.WriteFile(probe, []byte("ok"), 0o600); err != nil {
		return errorResponse("本地目录不可写：" + err.Error())
	}
	_ = os.Remove(probe)
	path := filepath.Join(root, stateFile)
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return map[string]any{"ok": true, "exists": false, "etag": "", "path": path}
	}
	if err != nil {
		return errorResponse("无法读取本地目录：" + err.Error())
	}
	var env webdavEnvelope
	if err := json.Unmarshal(raw, &env); err != nil || len(env.Vault) == 0 {
		return errorResponse("本地目录中的 SubVault 备份文件格式不正确")
	}
	return map[string]any{
		"ok": true, "exists": true, "notModified": false,
		"revision": env.Revision, "updatedAt": env.UpdatedAt, "etag": "", "path": path,
	}
}

func localDirPull(message map[string]any) map[string]any {
	root, err := localDirRoot(message)
	if err != nil {
		return errorResponse(err.Error())
	}
	path := filepath.Join(root, stateFile)
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return map[string]any{"ok": true, "exists": false}
	}
	if err != nil {
		return errorResponse("无法读取本地目录：" + err.Error())
	}
	var env webdavEnvelope
	if err := json.Unmarshal(raw, &env); err != nil || len(env.Vault) == 0 {
		return errorResponse("本地目录中的 SubVault 备份文件格式不正确")
	}
	return map[string]any{
		"ok": true, "exists": true,
		"revision": env.Revision, "updatedAt": env.UpdatedAt,
		"vault": env.Vault, "settings": env.Settings, "ignores": defaultIgnoresValue(env.Ignores),
		"etag": "", "path": path,
	}
}

func localDirPush(message map[string]any) map[string]any {
	root, err := localDirRoot(message)
	if err != nil {
		return errorResponse(err.Error())
	}
	vault := message["vault"]
	if vault == nil {
		return errorResponse("缺少加密密码库数据")
	}
	baseRevision := int64(0)
	if value, ok := message["baseRevision"].(float64); ok {
		baseRevision = int64(value)
	}
	path := filepath.Join(root, stateFile)
	existingRevision := int64(-1)
	if raw, err := os.ReadFile(path); err == nil {
		var env webdavEnvelope
		if json.Unmarshal(raw, &env) == nil {
			existingRevision = env.Revision
		} else {
			existingRevision = 0
		}
	}
	if existingRevision >= 0 && existingRevision != baseRevision {
		return map[string]any{"ok": false, "conflict": true, "error": "本地目录中的备份已被其他进程更新，请先恢复或确认后重试"}
	}
	now := time.Now().UnixMilli()
	envelope := map[string]any{
		"revision": baseRevision + 1, "updatedAt": now,
		"vault": vault, "settings": message["settings"], "ignores": defaultIgnoresValue(message["ignores"]),
	}
	body, err := json.Marshal(envelope)
	if err != nil {
		return errorResponse(err.Error())
	}
	if err := localDirWrite(path, body); err != nil {
		return errorResponse("写入本地目录失败：" + err.Error())
	}
	backupName := webdavBackupName(message["backupName"])
	archiveError := ""
	if backupName != "" {
		if err := localDirWrite(filepath.Join(root, backupName), body); err != nil {
			archiveError = "历史备份副本写入失败：" + err.Error()
		}
	}
	return map[string]any{
		"ok": true, "revision": baseRevision + 1, "updatedAt": now,
		"etag": "", "name": backupName, "archiveError": archiveError,
	}
}

func localDirListArchives(root string) []backupArchive {
	archives := []backupArchive{}
	entries, err := os.ReadDir(root)
	if err != nil {
		return archives
	}
	for _, entry := range entries {
		if entry.IsDir() || !backupNamePattern.MatchString(entry.Name()) {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		archives = append(archives, backupArchive{Name: entry.Name(), Modified: info.ModTime().UnixMilli(), Size: info.Size()})
	}
	sort.Slice(archives, func(i, j int) bool {
		if archives[i].Modified != archives[j].Modified {
			return archives[i].Modified > archives[j].Modified
		}
		return archives[i].Name > archives[j].Name
	})
	return archives
}

func localDirHistory(message map[string]any) map[string]any {
	root, err := localDirRoot(message)
	if err != nil {
		return errorResponse(err.Error())
	}
	archives := localDirListArchives(root)
	return map[string]any{"ok": true, "archives": archives, "count": len(archives)}
}

func localDirPrune(message map[string]any) map[string]any {
	root, err := localDirRoot(message)
	if err != nil {
		return errorResponse(err.Error())
	}
	keep := 0
	if value, ok := message["keep"].(float64); ok && int(value) > 0 {
		keep = int(value)
	}
	olderThanDays := 0
	if value, ok := message["olderThanDays"].(float64); ok && int(value) > 0 {
		olderThanDays = int(value)
	}
	if keep == 0 && olderThanDays == 0 {
		return map[string]any{
			"ok": true, "deleted": []any{}, "failures": []any{},
			"skipped": "未配置保留数量或过期天数",
		}
	}
	archives := localDirListArchives(root)
	cutoff := int64(0)
	if olderThanDays > 0 {
		cutoff = time.Now().AddDate(0, 0, -olderThanDays).UnixMilli()
	}
	deleted := []string{}
	failures := []string{}
	for index, archive := range archives {
		drop := keep > 0 && index >= keep
		if cutoff > 0 && archive.Modified > 0 && archive.Modified < cutoff {
			drop = true
		}
		if !drop {
			continue
		}
		if err := os.Remove(filepath.Join(root, archive.Name)); err != nil {
			failures = append(failures, archive.Name+"："+err.Error())
		} else {
			deleted = append(deleted, archive.Name)
		}
	}
	return map[string]any{
		"ok": true, "deleted": deleted, "failures": failures,
		"remaining": len(archives) - len(deleted), "keep": keep, "olderThanDays": olderThanDays,
	}
}

// ---------------------------------------------------------------------------
// S3-compatible object storage transport (AWS SigV4)
// ---------------------------------------------------------------------------

type s3Config struct {
	Endpoint  string
	Region    string
	Bucket    string
	Prefix    string
	AccessKey string
	SecretKey string
	PathStyle bool
}

func s3ConfigFrom(message map[string]any) (s3Config, error) {
	raw, _ := message["config"].(map[string]any)
	if raw == nil {
		return s3Config{}, errors.New("缺少 S3 配置")
	}
	cfg := s3Config{
		Endpoint:  strings.TrimRight(strings.TrimSpace(messageText(raw["endpoint"])), "/"),
		Region:    strings.TrimSpace(messageText(raw["region"])),
		Bucket:    strings.TrimSpace(messageText(raw["bucket"])),
		Prefix:    strings.Trim(strings.TrimSpace(messageText(raw["prefix"])), "/"),
		AccessKey: strings.TrimSpace(messageText(raw["accessKey"])),
		SecretKey: messageText(raw["secretKey"]),
		PathStyle: true,
	}
	if cfg.Region == "" {
		cfg.Region = "us-east-1"
	}
	if cfg.Prefix == "" {
		cfg.Prefix = "subvault"
	}
	parsed, err := url.Parse(cfg.Endpoint)
	if err != nil || cfg.Endpoint == "" || parsed.Host == "" ||
		(parsed.Scheme != "https" && !(parsed.Scheme == "http" && isLoopbackHost(parsed.Hostname()))) {
		return cfg, errors.New("S3 服务地址必须使用 HTTPS（本机测试可用 http://127.0.0.1）")
	}
	if cfg.Bucket == "" || len(cfg.Bucket) > 128 || strings.Contains(cfg.Bucket, "/") {
		return cfg, errors.New("请填写有效的 S3 存储桶名称")
	}
	if cfg.AccessKey == "" || cfg.SecretKey == "" {
		return cfg, errors.New("请填写 S3 Access Key 与 Secret Key")
	}
	if value, ok := raw["pathStyle"].(bool); ok {
		cfg.PathStyle = value
	}
	return cfg, nil
}

func s3DirKey(cfg s3Config, message map[string]any) string {
	prefix := cfg.Prefix
	key := vaultKeyFrom(message)
	if key != "" && key != "default" {
		prefix += "/" + key
	}
	return prefix
}

func awsURIEncode(value string, encodeSlash bool) string {
	var builder strings.Builder
	for i := 0; i < len(value); i++ {
		c := value[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
			c == '-' || c == '_' || c == '.' || c == '~' {
			builder.WriteByte(c)
		} else if c == '/' && !encodeSlash {
			builder.WriteByte(c)
		} else {
			builder.WriteString(fmt.Sprintf("%%%02X", c))
		}
	}
	return builder.String()
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func hmacSHA256(key []byte, text string) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(text))
	return mac.Sum(nil)
}

func s3Request(cfg s3Config, method, key string, bucketLevel bool, query map[string]string, body []byte, extra map[string]string) (int, http.Header, []byte, error) {
	endpoint, err := url.Parse(cfg.Endpoint)
	if err != nil {
		return 0, nil, nil, err
	}
	host := endpoint.Host
	canonicalURI := "/"
	if bucketLevel {
		if cfg.PathStyle {
			canonicalURI = "/" + awsURIEncode(cfg.Bucket, true)
		}
	} else if cfg.PathStyle {
		canonicalURI = "/" + awsURIEncode(cfg.Bucket, true) + "/" + awsURIEncode(key, false)
	} else {
		canonicalURI = "/" + awsURIEncode(key, false)
	}
	if !cfg.PathStyle {
		host = cfg.Bucket + "." + endpoint.Host
	}
	names := make([]string, 0, len(query))
	for name := range query {
		names = append(names, name)
	}
	sort.Strings(names)
	parts := make([]string, 0, len(names))
	for _, name := range names {
		parts = append(parts, awsURIEncode(name, true)+"="+awsURIEncode(query[name], true))
	}
	canonicalQuery := strings.Join(parts, "&")
	amzDate := time.Now().UTC().Format("20060102T150405Z")
	dateStamp := amzDate[:8]
	payloadHash := sha256Hex(body)
	canonicalHeaders := "host:" + host + "\n" +
		"x-amz-content-sha256:" + payloadHash + "\n" +
		"x-amz-date:" + amzDate + "\n"
	signedHeaders := "host;x-amz-content-sha256;x-amz-date"
	canonicalRequest := method + "\n" + canonicalURI + "\n" + canonicalQuery + "\n" +
		canonicalHeaders + "\n" + signedHeaders + "\n" + payloadHash
	scope := dateStamp + "/" + cfg.Region + "/s3/aws4_request"
	stringToSign := "AWS4-HMAC-SHA256\n" + amzDate + "\n" + scope + "\n" + sha256Hex([]byte(canonicalRequest))
	kDate := hmacSHA256([]byte("AWS4"+cfg.SecretKey), dateStamp)
	kRegion := hmacSHA256(kDate, cfg.Region)
	kService := hmacSHA256(kRegion, "s3")
	kSigning := hmacSHA256(kService, "aws4_request")
	signature := hex.EncodeToString(hmacSHA256(kSigning, stringToSign))
	authorization := "AWS4-HMAC-SHA256 Credential=" + cfg.AccessKey + "/" + scope +
		", SignedHeaders=" + signedHeaders + ", Signature=" + signature
	requestURL := endpoint.Scheme + "://" + host + canonicalURI
	if canonicalQuery != "" {
		requestURL += "?" + canonicalQuery
	}
	var reader io.Reader
	if len(body) > 0 {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequest(method, requestURL, reader)
	if err != nil {
		return 0, nil, nil, err
	}
	req.Header.Set("Authorization", authorization)
	req.Header.Set("x-amz-content-sha256", payloadHash)
	req.Header.Set("x-amz-date", amzDate)
	if len(body) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}
	for name, value := range extra {
		req.Header.Set(name, value)
	}
	client := &http.Client{
		Timeout: 25 * time.Second,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, nil, nil, err
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 32*1024*1024))
	return resp.StatusCode, resp.Header, data, nil
}

func s3Failure(status int, body []byte) string {
	snippet := strings.TrimSpace(string(body))
	if len(snippet) > 200 {
		snippet = snippet[:200]
	}
	if status == 401 || status == 403 {
		return fmt.Sprintf("S3 认证失败或无权访问（HTTP %d）", status)
	}
	if status == 404 && strings.Contains(snippet, "NoSuchBucket") {
		return "S3 存储桶不存在：" + snippet
	}
	if snippet != "" {
		return fmt.Sprintf("S3 返回 HTTP %d：%s", status, snippet)
	}
	return fmt.Sprintf("S3 返回 HTTP %d", status)
}

func s3Status(message map[string]any) map[string]any {
	cfg, err := s3ConfigFrom(message)
	if err != nil {
		return errorResponse(err.Error())
	}
	key := s3DirKey(cfg, message) + "/state.json"
	status, _, body, err := s3Request(cfg, http.MethodGet, key, false, nil, nil, nil)
	if err != nil {
		return errorResponse("S3 请求失败：" + err.Error())
	}
	if status == 404 {
		if strings.Contains(string(body), "NoSuchBucket") {
			return errorResponse(s3Failure(status, body))
		}
		return map[string]any{"ok": true, "exists": false, "etag": "", "path": key}
	}
	if status != 200 {
		return errorResponse(s3Failure(status, body))
	}
	var env webdavEnvelope
	if err := json.Unmarshal(body, &env); err != nil || len(env.Vault) == 0 {
		return errorResponse("S3 上的 SubVault 数据格式不正确")
	}
	return map[string]any{
		"ok": true, "exists": true, "notModified": false,
		"revision": env.Revision, "updatedAt": env.UpdatedAt, "path": key,
	}
}

func s3Pull(message map[string]any) map[string]any {
	cfg, err := s3ConfigFrom(message)
	if err != nil {
		return errorResponse(err.Error())
	}
	key := s3DirKey(cfg, message) + "/state.json"
	status, _, body, err := s3Request(cfg, http.MethodGet, key, false, nil, nil, nil)
	if err != nil {
		return errorResponse("S3 请求失败：" + err.Error())
	}
	if status == 404 {
		if strings.Contains(string(body), "NoSuchBucket") {
			return errorResponse(s3Failure(status, body))
		}
		return map[string]any{"ok": true, "exists": false}
	}
	if status != 200 {
		return errorResponse(s3Failure(status, body))
	}
	var env webdavEnvelope
	if err := json.Unmarshal(body, &env); err != nil || len(env.Vault) == 0 {
		return errorResponse("S3 上的 SubVault 数据格式不正确")
	}
	return map[string]any{
		"ok": true, "exists": true,
		"revision": env.Revision, "updatedAt": env.UpdatedAt,
		"vault": env.Vault, "settings": env.Settings, "ignores": defaultIgnoresValue(env.Ignores),
		"path": key,
	}
}

func s3Push(message map[string]any) map[string]any {
	cfg, err := s3ConfigFrom(message)
	if err != nil {
		return errorResponse(err.Error())
	}
	vault := message["vault"]
	if vault == nil {
		return errorResponse("缺少加密密码库数据")
	}
	dir := s3DirKey(cfg, message)
	key := dir + "/state.json"
	baseRevision := int64(0)
	if value, ok := message["baseRevision"].(float64); ok {
		baseRevision = int64(value)
	}
	status, headers, body, err := s3Request(cfg, http.MethodGet, key, false, nil, nil, nil)
	if err != nil {
		return errorResponse("S3 请求失败：" + err.Error())
	}
	exists := status == 200
	if !exists && status != 404 {
		return errorResponse(s3Failure(status, body))
	}
	if exists {
		var env webdavEnvelope
		if json.Unmarshal(body, &env) != nil || env.Revision != baseRevision {
			return map[string]any{"ok": false, "conflict": true, "error": "S3 上的备份已被其他设备更新，请先恢复或确认后重试"}
		}
	}
	now := time.Now().UnixMilli()
	envelope := map[string]any{
		"revision": baseRevision + 1, "updatedAt": now,
		"vault": vault, "settings": message["settings"], "ignores": defaultIgnoresValue(message["ignores"]),
	}
	payload, err := json.Marshal(envelope)
	if err != nil {
		return errorResponse(err.Error())
	}
	extra := map[string]string{}
	if exists {
		if etag := strings.TrimSpace(headers.Get("ETag")); etag != "" {
			extra["If-Match"] = etag
		}
	} else {
		extra["If-None-Match"] = "*"
	}
	status, respHeaders, respBody, err := s3Request(cfg, http.MethodPut, key, false, nil, payload, extra)
	if err != nil {
		return errorResponse("S3 请求失败：" + err.Error())
	}
	if status == 412 || status == 409 {
		return map[string]any{"ok": false, "conflict": true, "status": status}
	}
	if status != 200 && status != 201 && status != 204 {
		return errorResponse(s3Failure(status, respBody))
	}
	backupName := webdavBackupName(message["backupName"])
	archiveError := ""
	if backupName != "" {
		archiveStatus, _, archiveBody, archiveErr := s3Request(cfg, http.MethodPut, dir+"/"+backupName, false, nil, payload, nil)
		if archiveErr != nil {
			archiveError = "历史备份副本写入失败：" + archiveErr.Error()
		} else if archiveStatus != 200 && archiveStatus != 201 && archiveStatus != 204 {
			archiveError = fmt.Sprintf("历史备份副本写入失败（HTTP %d）%s", archiveStatus, s3Failure(archiveStatus, archiveBody))
		}
	}
	return map[string]any{
		"ok": true, "revision": baseRevision + 1, "updatedAt": now,
		"etag": strings.TrimSpace(respHeaders.Get("ETag")), "name": backupName, "archiveError": archiveError,
	}
}

var regexpContents = regexp.MustCompile(`(?s)<Contents>(.*?)</Contents>`)

func s3ListArchives(cfg s3Config, dir string) ([]backupArchive, error) {
	archives := []backupArchive{}
	prefix := dir + "/"
	continuation := ""
	for page := 0; page < 50; page++ {
		query := map[string]string{"list-type": "2", "prefix": prefix}
		if continuation != "" {
			query["continuation-token"] = continuation
		}
		status, _, body, err := s3Request(cfg, http.MethodGet, "", true, query, nil, nil)
		if err != nil {
			return archives, err
		}
		if status != 200 {
			return archives, errors.New(s3Failure(status, body))
		}
		xmlText := string(body)
		for _, block := range regexpContents.FindAllStringSubmatch(xmlText, -1) {
			objectKey := xmlTagText(block[1], "Key")
			name := objectKey
			if slash := strings.LastIndex(name, "/"); slash >= 0 {
				name = name[slash+1:]
			}
			if !backupNamePattern.MatchString(name) {
				continue
			}
			size, _ := strconv.ParseInt(xmlTagText(block[1], "Size"), 10, 64)
			archives = append(archives, backupArchive{
				Name: name, Modified: parseDavModified(xmlTagText(block[1], "LastModified")), Size: size,
			})
		}
		if xmlTagText(xmlText, "IsTruncated") != "true" {
			break
		}
		continuation = xmlTagText(xmlText, "NextContinuationToken")
		if continuation == "" {
			break
		}
	}
	sort.Slice(archives, func(i, j int) bool {
		if archives[i].Modified != archives[j].Modified {
			return archives[i].Modified > archives[j].Modified
		}
		return archives[i].Name > archives[j].Name
	})
	return archives, nil
}

func s3History(message map[string]any) map[string]any {
	cfg, err := s3ConfigFrom(message)
	if err != nil {
		return errorResponse(err.Error())
	}
	archives, err := s3ListArchives(cfg, s3DirKey(cfg, message))
	if err != nil {
		return errorResponse(err.Error())
	}
	return map[string]any{"ok": true, "archives": archives, "count": len(archives)}
}

func s3Prune(message map[string]any) map[string]any {
	cfg, err := s3ConfigFrom(message)
	if err != nil {
		return errorResponse(err.Error())
	}
	keep := 0
	if value, ok := message["keep"].(float64); ok && int(value) > 0 {
		keep = int(value)
	}
	olderThanDays := 0
	if value, ok := message["olderThanDays"].(float64); ok && int(value) > 0 {
		olderThanDays = int(value)
	}
	if keep == 0 && olderThanDays == 0 {
		return map[string]any{
			"ok": true, "deleted": []any{}, "failures": []any{},
			"skipped": "未配置保留数量或过期天数",
		}
	}
	dir := s3DirKey(cfg, message)
	archives, err := s3ListArchives(cfg, dir)
	if err != nil {
		return errorResponse(err.Error())
	}
	cutoff := int64(0)
	if olderThanDays > 0 {
		cutoff = time.Now().AddDate(0, 0, -olderThanDays).UnixMilli()
	}
	deleted := []string{}
	failures := []string{}
	for index, archive := range archives {
		drop := keep > 0 && index >= keep
		if cutoff > 0 && archive.Modified > 0 && archive.Modified < cutoff {
			drop = true
		}
		if !drop {
			continue
		}
		status, _, body, err := s3Request(cfg, http.MethodDelete, dir+"/"+archive.Name, false, nil, nil, nil)
		if err == nil && (status == 200 || status == 204 || status == 404) {
			deleted = append(deleted, archive.Name)
			continue
		}
		if err != nil {
			failures = append(failures, archive.Name+"："+err.Error())
		} else {
			failures = append(failures, archive.Name+"："+s3Failure(status, body))
		}
	}
	return map[string]any{
		"ok": true, "deleted": deleted, "failures": failures,
		"remaining": len(archives) - len(deleted), "keep": keep, "olderThanDays": olderThanDays,
	}
}
