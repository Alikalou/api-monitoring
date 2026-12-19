There are three things to consider here, first is how the components are communicating with each other.
Second is, the REST api design we are having for our management API.
Third is communication that is asynchronous in our system, like the polling by the monitoring engine of the DB every 2 seconds, or the polling by the dashboard (frontend) of the management API.

Below, is a concise summary of this section:
### **Communication mechanisms**

|Components|Mechanism|
|---|---|
|Dashboard ↔ Management API|HTTP/JSON|
|Management API ↔ Database|On-demand SQL queries|
|Monitoring Engine ↔ Database|SQL queries and periodic polling|
|Monitoring Engine ↔ API Simulator|HTTP/HTTPS|
|Components within the same process|JavaScript function calls|

### **Management API**

The Management API follows REST principles and exposes operations for endpoint configuration, monitoring history, operational state retrieval, execution cancellation and engine status.

The proposed MVP endpoints are:

| Method | Route                       | Purpose                                           |
| ------ | --------------------------- | ------------------------------------------------- |
| GET    | `/endpoints`                | List endpoints and their operational states       |
| POST   | `/endpoints`                | Register an endpoint                              |
| GET    | `/endpoints/:id`            | Retrieve endpoint details                         |
| PATCH  | `/endpoints/:id`            | Modify configuration or enable/disable monitoring |
| GET    | `/endpoints/:id/executions` | Retrieve monitoring history                       |
| GET    | `/executions/:id`           | Retrieve execution details                        |
| POST   | `/executions/:id/cancel`    | Request execution cancellation                    |
| GET    | `/engine/status`            | Retrieve monitoring engine status                 |

Detailed JSON schemas can be defined during implementation.

### **Communication decisions**

- The dashboard polls the Management API every two seconds.
    
- The monitoring engine polls the database every two seconds for configuration changes and cancellation requests.
    
- Both backend processes communicate indirectly through the shared database.
    
- Configuration writes belong to the Management API, while monitoring results and operational state writes belong to the Monitoring Engine.
    
- Cancellation requests are communicated through the nullable `cancellation_requested_at` attribute.
    
- Periodic polling is preferred over event-driven communication due to its simplicity and suitability for the MVP's scale.