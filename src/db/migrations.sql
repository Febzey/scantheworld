CREATE TABLE IF NOT EXISTS clients (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    token VARCHAR(255) NOT NULL UNIQUE,
    -- Mirror runtime schema tweak that also tracks the last-known agent IP.
    ip_address VARCHAR(45),
    last_seen DATETIME
);

-- Table: ip_addresses
CREATE TABLE IF NOT EXISTS ip_addresses (
    id INT AUTO_INCREMENT PRIMARY KEY,
    address VARCHAR(45) NOT NULL,
    hostname VARCHAR(255),
    os VARCHAR(255),
    last_seen DATETIME
);

-- Table: ports
CREATE TABLE IF NOT EXISTS ports (
    id INT AUTO_INCREMENT PRIMARY KEY,
    ip_id INT NOT NULL,
    port INT NOT NULL,
    protocol VARCHAR(10) NOT NULL,
    service VARCHAR(255),
    status VARCHAR(50) NOT NULL,
    FOREIGN KEY (ip_id) REFERENCES ip_addresses(id) ON DELETE CASCADE
);

-- Table: scan_tasks
CREATE TABLE IF NOT EXISTS scan_tasks (
    id INT AUTO_INCREMENT PRIMARY KEY,
    client_id INT NOT NULL,
    ip_range VARCHAR(255) NOT NULL,
    blocklist TEXT,
    assigned_at DATETIME NOT NULL,
    completed_at DATETIME,
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
);

-- Table: ip_reports
CREATE TABLE IF NOT EXISTS ip_reports (
    id INT AUTO_INCREMENT PRIMARY KEY,
    client_id INT NOT NULL,
    ip_id INT NOT NULL,
    report_time DATETIME NOT NULL,
    data TEXT,
    FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE,
    FOREIGN KEY (ip_id) REFERENCES ip_addresses(id) ON DELETE CASCADE
);
