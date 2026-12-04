// 读取 macOS 系统日历（EventKit）在指定窗口内的事件，输出 JSON。
// 用法：macos-calendar --days 14 [--skip 中国大陆节假日,生日] [--calendars 工作,个人]
import Foundation
import EventKit

struct Options {
    var days = 14
    var skip: Set<String> = ["中国大陆节假日", "生日", "Siri建议", "Siri 在应用中找到"]
    var only: Set<String> = []
    var onlyIds: Set<String> = []
    var list = false
}

func parseArgs() -> Options {
    var opts = Options()
    var iterator = CommandLine.arguments.dropFirst().makeIterator()
    while let arg = iterator.next() {
        switch arg {
        case "--days":
            if let value = iterator.next(), let days = Int(value) { opts.days = max(1, min(days, 120)) }
        case "--skip":
            if let value = iterator.next() {
                opts.skip = Set(value.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty })
            }
        case "--list":
            opts.list = true
        case "--calendar-ids":
            if let value = iterator.next() {
                opts.onlyIds = Set(value.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty })
            }
        case "--calendars":
            if let value = iterator.next() {
                opts.only = Set(value.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty })
            }
        default:
            break
        }
    }
    return opts
}

func emit(_ payload: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),
       let text = String(data: data, encoding: .utf8) {
        print(text)
    }
}

let opts = parseArgs()
let store = EKEventStore()
let sem = DispatchSemaphore(value: 0)
var granted = false
if #available(macOS 14.0, *) {
    store.requestFullAccessToEvents { ok, _ in granted = ok; sem.signal() }
} else {
    store.requestAccess(to: .event) { ok, _ in granted = ok; sem.signal() }
}
_ = sem.wait(timeout: .now() + 20)

let status = EKEventStore.authorizationStatus(for: .event)
guard granted || status == .fullAccess || status == .authorized else {
    emit(["ok": false, "error": "没有日历访问权限，请在 系统设置 → 隐私与安全性 → 日历 中允许本应用"])
    exit(2)
}

if opts.list {
    var rows: [[String: Any]] = []
    for calendar in store.calendars(for: .event) {
        rows.append([
            "title": calendar.title,
            "id": calendar.calendarIdentifier,
            "source": calendar.source?.title ?? "",
            "allowsModify": calendar.allowsContentModifications,
        ])
    }
    rows.sort { ($0["source"] as? String ?? "", $0["title"] as? String ?? "") < ($1["source"] as? String ?? "", $1["title"] as? String ?? "") }
    emit(["ok": true, "count": rows.count, "calendars": rows])
    exit(0)
}

let cal = Calendar.current
let now = Date()
let start = cal.date(byAdding: .day, value: -1, to: cal.startOfDay(for: now))!
let end = cal.date(byAdding: .day, value: opts.days + 1, to: cal.startOfDay(for: now))!
let predicate = store.predicateForEvents(withStart: start, end: end, calendars: nil)
let formatter = DateFormatter()
formatter.locale = Locale(identifier: "en_US_POSIX")
formatter.dateFormat = "yyyy-MM-dd"
let timeFormatter = DateFormatter()
timeFormatter.locale = Locale(identifier: "en_US_POSIX")
timeFormatter.dateFormat = "HH:mm"

var events: [[String: Any]] = []
for event in store.events(matching: predicate) {
    let calendarName = event.calendar?.title ?? ""
    let calendarId = event.calendar?.calendarIdentifier ?? ""
    if !opts.onlyIds.isEmpty {
        if !opts.onlyIds.contains(calendarId) { continue }
    } else if !opts.only.isEmpty && !opts.only.contains(calendarName) { continue }
    if opts.skip.contains(calendarName) { continue }
    let isAllDay = event.isAllDay
    let title = (event.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if title.isEmpty { continue }
    events.append([
        "uid": "ek:" + (event.calendar?.calendarIdentifier ?? "cal") + ":" + (event.eventIdentifier ?? UUID().uuidString),
        "calendar": calendarName,
        "title": title,
        "date": formatter.string(from: event.startDate ?? now),
        "startTime": isAllDay ? "" : timeFormatter.string(from: event.startDate ?? now),
        "endTime": isAllDay ? "" : timeFormatter.string(from: event.endDate ?? event.startDate ?? now),
        "allDay": isAllDay,
        "minutes": isAllDay ? 0 : Int(max(0, (event.endDate ?? now).timeIntervalSince(event.startDate ?? now)) / 60),
        "location": event.location ?? "",
    ])
}
events.sort { ($0["date"] as? String ?? "", $0["startTime"] as? String ?? "") < ($1["date"] as? String ?? "", $1["startTime"] as? String ?? "") }
emit(["ok": true, "generatedAt": ISO8601DateFormatter().string(from: now), "days": opts.days, "count": events.count, "events": events])
